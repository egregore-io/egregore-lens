import { describe, expect, it, vi } from "vitest";
import { createEditorDocument } from "./document";
import { computeContributionWindow, runContextContribution } from "./contextContribution";
import { createCallbackFence } from "./fence";
import type { ContextContributedItem } from "./types";

describe("contributeContextItems (150ms monotonic deadline, contained extraction, isolation)", () => {
  it("computes window without splitting surrogate pairs", () => {
    const lineText = "😀".repeat(1200); // 2400 UTF-16 units (> 2000)
    const doc = createEditorDocument({ label: "emoji.txt", text: lineText });
    const win = computeContributionWindow(
      { from: 0, to: lineText.length },
      1200,
      (range) => doc.slice(range),
    );
    expect(win.to - win.from).toBeLessThanOrEqual(2000);
    // Must not start on a low surrogate or end on a high surrogate
    const firstCode = win.text.charCodeAt(0);
    const lastCode = win.text.charCodeAt(win.text.length - 1);
    expect(firstCode < 0xdc00 || firstCode > 0xdfff).toBe(true);
    expect(lastCode < 0xd800 || lastCode > 0xdbff).toBe(true);
    doc.dispose({ unsaved: "consumer-owns" });
  });

  it("enforces 150ms monotonic deadline at sync return, promise settlement, validation, and adoption", async () => {
    let clock = 1000;
    const now = () => clock;
    const report = vi.fn();
    const fence = createCallbackFence("test.md", report);
    const doc = createEditorDocument({ label: "test.md", text: "helo world" });

    // 1. Sync return past deadline -> discarded
    const syncLate = await runContextContribution({
      documentId: doc.id,
      version: 0,
      selectionGeneration: 0,
      pointer: 2,
      line: { number: 1, from: 0, to: 10 },
      window: { from: 0, to: 10, text: "helo world" },
      wordHint: { from: 0, to: 4 },
      selection: { from: 2, to: 2 },
      readSlice: (r) => doc.slice(r),
      isStillCurrent: () => true,
      fence,
      now,
      contributor: () => {
        clock += 200; // crossed 150ms deadline synchronously
        return [{ id: "fix1", label: "hello", target: { from: 0, to: 4 }, expectText: "helo" }];
      },
    });
    expect(syncLate).toEqual([]);

    // 2. Promise settles past deadline -> discarded without reading candidates
    clock = 2000;
    const readSpy = vi.fn(() => 1);
    const lateArray = {};
    Object.defineProperty(lateArray, "length", { get: readSpy });
    const asyncLate = await runContextContribution({
      documentId: doc.id,
      version: 0,
      selectionGeneration: 0,
      pointer: 2,
      line: { number: 1, from: 0, to: 10 },
      window: { from: 0, to: 10, text: "helo world" },
      wordHint: { from: 0, to: 4 },
      selection: { from: 2, to: 2 },
      readSlice: (r) => doc.slice(r),
      isStillCurrent: () => true,
      fence,
      now,
      contributor: async () => {
        clock += 160;
        return lateArray as unknown as readonly ContextContributedItem[];
      },
    });
    expect(asyncLate).toEqual([]);
    expect(readSpy).not.toHaveBeenCalled();

    // 3. Valid bounded extraction: max 32 inspected, dedup first id, max 8 kept, expectText verified
    clock = 3000;
    const candidates: ContextContributedItem[] = [];
    for (let i = 0; i < 40; i += 1) {
      candidates.push({
        id: i === 1 ? "s0" : `s${i}`, // duplicate id at index 1
        label: `Suggestion ${i}`,
        target: { from: 0, to: 4 },
        expectText: i === 2 ? "WRONG" : "helo", // mismatch at index 2
      });
    }
    const valid = await runContextContribution({
      documentId: doc.id,
      version: 0,
      selectionGeneration: 0,
      pointer: 2,
      line: { number: 1, from: 0, to: 10 },
      window: { from: 0, to: 10, text: "helo world" },
      wordHint: { from: 0, to: 4 },
      selection: { from: 2, to: 2 },
      readSlice: (r) => doc.slice(r),
      isStillCurrent: () => true,
      fence,
      now,
      contributor: () => candidates,
    });
    expect(valid).toHaveLength(8);
    expect(valid[0]).toEqual({
      id: "s0",
      label: "Suggestion 0",
      target: { from: 0, to: 4 },
      expectText: "helo",
    });
    // Index 1 (dup s0) and index 2 (WRONG expectText) were dropped
    expect(valid[1].id).toBe("s3");

    // 4. Stale/retired ownership before adoption -> dropped
    clock = 4000;
    const stale = await runContextContribution({
      documentId: doc.id,
      version: 0,
      selectionGeneration: 0,
      pointer: 2,
      line: { number: 1, from: 0, to: 10 },
      window: { from: 0, to: 10, text: "helo world" },
      wordHint: { from: 0, to: 4 },
      selection: { from: 2, to: 2 },
      readSlice: (r) => doc.slice(r),
      isStillCurrent: () => false,
      fence,
      now,
      contributor: () => [{ id: "fix1", label: "hello", target: { from: 0, to: 4 }, expectText: "helo" }],
    });
    expect(stale).toEqual([]);

    // 5. Throwing contributor is isolated and returns []
    clock = 5000;
    const throwing = await runContextContribution({
      documentId: doc.id,
      version: 0,
      selectionGeneration: 0,
      pointer: 2,
      line: { number: 1, from: 0, to: 10 },
      window: { from: 0, to: 10, text: "helo world" },
      wordHint: { from: 0, to: 4 },
      selection: { from: 2, to: 2 },
      readSlice: (r) => doc.slice(r),
      isStillCurrent: () => true,
      fence,
      now,
      contributor: () => {
        throw new Error("boom");
      },
    });
    expect(throwing).toEqual([]);
    expect(report).toHaveBeenCalled();

    doc.dispose({ unsaved: "consumer-owns" });
  });
});
