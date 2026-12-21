import { describe, expect, it } from "vitest";
import type { ControlRequestEntry } from "@/stores/controlRequests/controlRequests";
import {
  controlRequestVisibleForSession,
  extractControlRequestDetails,
  normalizeControlRequestDetails,
  selectVisibleControlRequestForSession,
  userMayAnswerControlRequest,
} from "./controlRequestFormat";

describe("userMayAnswerControlRequest", () => {
  it("allows only user-answerable control request audiences", () => {
    expect(userMayAnswerControlRequest({ audience: "user" })).toBe(true);
    expect(userMayAnswerControlRequest({ audience: "both" })).toBe(true);
    expect(userMayAnswerControlRequest({ audience: "model" })).toBe(false);
  });

  it("keeps current-session model requests visible for read-only observation", () => {
    expect(
      controlRequestVisibleForSession(
        { sessionId: "s1", resolution: null },
        "s1",
      ),
    ).toBe(true);
  });

  it("is current-session only — no global/null card that leaks everywhere", () => {
    // A session-less request (lost its anchor) must NOT show in any session…
    expect(
      controlRequestVisibleForSession({ sessionId: null, resolution: null }, "s1"),
    ).toBe(false);
    // …nor in the draft (no active session)…
    expect(
      controlRequestVisibleForSession({ sessionId: null, resolution: null }, null),
    ).toBe(false);
    // …and a real request only shows in ITS session, not another.
    expect(
      controlRequestVisibleForSession({ sessionId: "s1", resolution: null }, "s2"),
    ).toBe(false);
    expect(
      controlRequestVisibleForSession({ sessionId: "s1", resolution: null }, null),
    ).toBe(false);
  });

  it("prioritizes user-answerable requests over model-only visible requests", () => {
    const modelOnly = request({
      audience: "model",
      resolution: null,
      sessionId: "s1",
    });
    const userAnswerable = request({
      audience: "user",
      resolution: null,
      sessionId: "s1",
    });

    expect(
      selectVisibleControlRequestForSession([modelOnly, userAnswerable], "s1"),
    ).toBe(userAnswerable);
  });
});

describe("extractControlRequestDetails and normalizeControlRequestDetails", () => {
  it("handles mixed structured diff object/array and string patch without throwing or hiding distinct edits", () => {
    const objAndPatch = extractControlRequestDetails({
      path: "src/a.ts",
      diff: { oldText: "a", newText: "b" },
      patch: "- x\n+ y",
    });
    expect(objAndPatch?.path).toBeUndefined();
    expect(objAndPatch?.diffLines).toBeUndefined();
    expect(objAndPatch?.formattedArgs).toContain('"newText": "b"');
    expect(objAndPatch?.formattedArgs).toContain("+ y");
    expect(objAndPatch?.previewLine).toBe("src/a.ts (+other edits)");

    const malformedDiffAndPatch = extractControlRequestDetails({
      path: "src/b.ts",
      diff: { unrelated: 1 },
      patch: "- old\n+ new",
    });
    expect(malformedDiffAndPatch?.path).toBeUndefined();
    expect(malformedDiffAndPatch?.diffLines).toBeUndefined();
    expect(malformedDiffAndPatch?.formattedArgs).toContain('"unrelated": 1');
    expect(malformedDiffAndPatch?.formattedArgs).toContain("+ new");
    expect(malformedDiffAndPatch?.previewLine).toBe("src/b.ts (+details)");

    const stringDiffAndStructuredPatch = extractControlRequestDetails({
      path: "src/c.ts",
      diff: "- left\n+ right",
      patch: [{ type: "diff", oldText: "p1", newText: "p2" }],
    });
    expect(stringDiffAndStructuredPatch?.path).toBeUndefined();
    expect(stringDiffAndStructuredPatch?.diffLines).toBeUndefined();
    expect(stringDiffAndStructuredPatch?.formattedArgs).toContain("+ right");
    expect(stringDiffAndStructuredPatch?.formattedArgs).toContain('"newText": "p2"');
    expect(stringDiffAndStructuredPatch?.previewLine).toBe("src/c.ts (+other edits)");
  });

  it("extracts mixed arrays of structured diffs, raw strings, nulls, numbers, and malformed objects safely", () => {
    const details = extractControlRequestDetails({
      path: "src/file.rs",
      diff: [
        { type: "diff", path: "src/file.rs", oldText: "fn old()", newText: "fn new()" },
        "- remove_me\n+ add_me",
        null,
        undefined,
        123,
        { type: "diff", oldText: null, newText: "created line" },
        { malformed: true },
      ],
    });
    expect(details?.path).toBeUndefined();
    expect(details?.diffLines).toBeUndefined();
    expect(details?.previewLine).toBe("src/file.rs (+details)");
    expect(details?.formattedArgs).toContain("fn new()");
    expect(details?.formattedArgs).toContain("add_me");
    expect(details?.formattedArgs).toContain("123");
    expect(details?.formattedArgs).toContain("created line");
    expect(details?.formattedArgs).toContain('"malformed": true');
  });

  it("handles non-string oldText/newText/old_string/new_string safely", () => {
    const mixedAliases = extractControlRequestDetails({
      path: "src/alias.ts",
      old_string: 42,
      oldText: "old_line",
      new_string: { obj: true },
      newText: "new_line",
    });
    expect(mixedAliases?.path).toBeUndefined();
    expect(mixedAliases?.diffLines).toBeUndefined();
    expect(mixedAliases?.formattedArgs).toContain("42");
    expect(mixedAliases?.formattedArgs).toContain('"obj": true');
    expect(mixedAliases?.formattedArgs).toContain("old_line");
    expect(mixedAliases?.formattedArgs).toContain("new_line");

    const onlyNonStrings = extractControlRequestDetails({
      path: "src/nonstring.ts",
      oldText: { bad: 1 },
      newText: 99,
    });
    expect(onlyNonStrings?.diffLines).toBeUndefined();
    expect(onlyNonStrings?.formattedArgs).toContain('"bad": 1');
    expect(onlyNonStrings?.formattedArgs).toContain("99");
  });

  it("handles rawInput patch alongside structured content blocks without crashing or hiding other files", () => {
    const withPatchAndContent = extractControlRequestDetails(
      { patch: "- fromPatch\n+ toPatch", content: [{ type: "diff", path: "src/x.ts", oldText: "a", newText: "b" }] },
      [{ type: "diff", path: "src/y.ts", oldText: "c", newText: "d" }],
    );
    expect(withPatchAndContent?.path).toBeUndefined();
    expect(withPatchAndContent?.diffLines).toBeUndefined();
    expect(withPatchAndContent?.formattedArgs).toContain("fromPatch");
    expect(withPatchAndContent?.formattedArgs).toContain("src/x.ts");
    expect(withPatchAndContent?.formattedArgs).toContain("src/y.ts");
    expect(withPatchAndContent?.previewLine).toBe("src/x.ts (+1 file)");

    const fallbackToContent = extractControlRequestDetails(
      { diff: { broken: true } },
      [{ type: "diff", path: "src/y.ts", oldText: "c", newText: "d" }, null, 12],
    );
    expect(fallbackToContent?.path).toBeUndefined();
    expect(fallbackToContent?.diffLines).toBeUndefined();
    expect(fallbackToContent?.formattedArgs).toContain('"broken": true');
    expect(fallbackToContent?.formattedArgs).toContain("src/y.ts");
    expect(fallbackToContent?.formattedArgs).toContain("12");
    expect(fallbackToContent?.previewLine).toBe("src/y.ts (+details)");

    // Plain write_file string content stays formattedArgs instead of being misread as a diff.
    const plainContent = extractControlRequestDetails({
      path: "notes.txt",
      content: "hello world",
    });
    expect(plainContent?.diffLines).toBeUndefined();
    expect(plainContent?.formattedArgs).toContain("hello world");
  });

  it("normalizes malformed ControlRequestDetails safely for rendering", () => {
    const normalized = normalizeControlRequestDetails({
      path: "src/render.ts",
      previewLine: "preview",
      diffLines: [
        { kind: "del", text: "- old" },
        "+ raw_add",
        null,
        7,
        { oldText: "o", newText: "n" },
        { kind: "add", text: { notString: true } },
      ],
    });
    expect(normalized?.diffLines).toEqual([
      { kind: "del", text: "- old" },
      { kind: "add", text: "+ raw_add" },
      { kind: "del", text: "- o" },
      { kind: "add", text: "+ n" },
    ]);
    expect(normalizeControlRequestDetails({ diffLines: "- a\n+ b" })?.diffLines).toEqual([
      { kind: "del", text: "- a" },
      { kind: "add", text: "+ b" },
    ]);
  });

  it("falls back to faithful full arguments for multi-file and ambiguous-file permission diffs", () => {
    // 1. Two-file structured diff array via toolCall.content (extraContent)
    const twoFileExtra = extractControlRequestDetails(
      undefined,
      [
        { type: "diff", path: "src/a.ts", oldText: "a1", newText: "a2" },
        { type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" },
      ],
    );
    expect(twoFileExtra?.path).toBeUndefined();
    expect(twoFileExtra?.diffLines).toBeUndefined();
    expect(twoFileExtra?.formattedArgs).toContain("src/a.ts");
    expect(twoFileExtra?.formattedArgs).toContain("src/b.ts");
    expect(twoFileExtra?.formattedArgs).toContain("a2");
    expect(twoFileExtra?.formattedArgs).toContain("b2");
    expect(twoFileExtra?.previewLine).toBe("src/a.ts (+1 file)");

    // 2. Two-file structured diff array via rawInput.diff
    const twoFileRawDiff = extractControlRequestDetails({
      diff: [
        { type: "diff", path: "src/a.ts", oldText: "a1", newText: "a2" },
        { type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" },
      ],
    });
    expect(twoFileRawDiff?.path).toBeUndefined();
    expect(twoFileRawDiff?.diffLines).toBeUndefined();
    expect(twoFileRawDiff?.formattedArgs).toContain("src/a.ts");
    expect(twoFileRawDiff?.formattedArgs).toContain("src/b.ts");
    expect(twoFileRawDiff?.formattedArgs).toContain("a2");
    expect(twoFileRawDiff?.formattedArgs).toContain("b2");
    expect(twoFileRawDiff?.previewLine).toBe("src/a.ts (+1 file)");

    // 3. Two-file structured edits array via rawInput.edits
    const twoFileEdits = extractControlRequestDetails({
      edits: [
        { path: "src/a.ts", oldText: "a1", newText: "a2" },
        { path: "src/b.ts", oldText: "b1", newText: "b2" },
      ],
    });
    expect(twoFileEdits?.path).toBeUndefined();
    expect(twoFileEdits?.diffLines).toBeUndefined();
    expect(twoFileEdits?.formattedArgs).toContain("src/a.ts");
    expect(twoFileEdits?.formattedArgs).toContain("src/b.ts");
    expect(twoFileEdits?.formattedArgs).toContain("a2");
    expect(twoFileEdits?.formattedArgs).toContain("b2");
    expect(twoFileEdits?.previewLine).toBe("src/a.ts (+1 file)");

    // 4. Mixed top-level rawInput.path = "src/a.ts" + diff entry targeting "src/b.ts"
    const mixedTopAndDiff = extractControlRequestDetails({
      path: "src/a.ts",
      diff: [{ type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" }],
    });
    expect(mixedTopAndDiff?.path).toBeUndefined();
    expect(mixedTopAndDiff?.diffLines).toBeUndefined();
    expect(mixedTopAndDiff?.formattedArgs).toContain("src/a.ts");
    expect(mixedTopAndDiff?.formattedArgs).toContain("src/b.ts");
    expect(mixedTopAndDiff?.formattedArgs).toContain("b2");
    expect(mixedTopAndDiff?.previewLine).toBe("src/a.ts (+1 file)");

    const mixedTopAndExtra = extractControlRequestDetails(
      { path: "src/a.ts" },
      [{ type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" }],
    );
    expect(mixedTopAndExtra?.path).toBeUndefined();
    expect(mixedTopAndExtra?.diffLines).toBeUndefined();
    expect(mixedTopAndExtra?.formattedArgs).toContain("src/a.ts");
    expect(mixedTopAndExtra?.formattedArgs).toContain("src/b.ts");
    expect(mixedTopAndExtra?.formattedArgs).toContain("b2");
    expect(mixedTopAndExtra?.previewLine).toBe("src/a.ts (+1 file)");

    const singleInputWithTwoFileExtra = extractControlRequestDetails(
      { path: "src/a.ts", oldText: "a1", newText: "a2" },
      [
        { type: "diff", path: "src/a.ts", oldText: "a1", newText: "a2" },
        { type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" },
      ],
    );
    expect(singleInputWithTwoFileExtra?.path).toBeUndefined();
    expect(singleInputWithTwoFileExtra?.diffLines).toBeUndefined();
    expect(singleInputWithTwoFileExtra?.formattedArgs).toContain("src/a.ts");
    expect(singleInputWithTwoFileExtra?.formattedArgs).toContain("src/b.ts");
    expect(singleInputWithTwoFileExtra?.formattedArgs).toContain("b2");
    expect(singleInputWithTwoFileExtra?.previewLine).toBe("src/a.ts (+1 file)");

    // 5. Two-file unified patch string (diff --git headers)
    const twoFileGitPatch = extractControlRequestDetails({
      patch: [
        "diff --git a/src/a.ts b/src/a.ts",
        "--- a/src/a.ts",
        "+++ b/src/a.ts",
        "@@ -1 +1 @@",
        "-a1",
        "+a2",
        "diff --git a/src/b.ts b/src/b.ts",
        "--- a/src/b.ts",
        "+++ b/src/b.ts",
        "@@ -1 +1 @@",
        "-b1",
        "+b2",
      ].join("\n"),
    });
    expect(twoFileGitPatch?.path).toBeUndefined();
    expect(twoFileGitPatch?.diffLines).toBeUndefined();
    expect(twoFileGitPatch?.formattedArgs).toContain("src/a.ts");
    expect(twoFileGitPatch?.formattedArgs).toContain("src/b.ts");
    expect(twoFileGitPatch?.formattedArgs).toContain("+a2");
    expect(twoFileGitPatch?.formattedArgs).toContain("+b2");
    expect(twoFileGitPatch?.previewLine).toBe("src/a.ts (+1 file)");

    // 6. Two-file unified patch string (two +++ b/... headers without diff --git)
    const twoFilePlusHeaders = extractControlRequestDetails({
      patch: [
        "+++ b/src/a.ts",
        "-a1",
        "+a2",
        "+++ b/src/b.ts",
        "-b1",
        "+b2",
      ].join("\n"),
    });
    expect(twoFilePlusHeaders?.path).toBeUndefined();
    expect(twoFilePlusHeaders?.diffLines).toBeUndefined();
    expect(twoFilePlusHeaders?.formattedArgs).toContain("src/a.ts");
    expect(twoFilePlusHeaders?.formattedArgs).toContain("src/b.ts");
    expect(twoFilePlusHeaders?.formattedArgs).toContain("+a2");
    expect(twoFilePlusHeaders?.formattedArgs).toContain("+b2");
    expect(twoFilePlusHeaders?.previewLine).toBe("src/a.ts (+1 file)");

    // 7. Ambiguous ownership: one entry has a path and another omits a path (no top-level owner path)
    const ambiguousOwnership = extractControlRequestDetails({
      diff: [
        { type: "diff", path: "src/a.ts", oldText: "a1", newText: "a2" },
        { type: "diff", oldText: "b1", newText: "b2" },
      ],
    });
    expect(ambiguousOwnership?.path).toBeUndefined();
    expect(ambiguousOwnership?.diffLines).toBeUndefined();
    expect(ambiguousOwnership?.formattedArgs).toContain("src/a.ts");
    expect(ambiguousOwnership?.formattedArgs).toContain("a2");
    expect(ambiguousOwnership?.formattedArgs).toContain("b2");
    expect(ambiguousOwnership?.previewLine).not.toBe("src/a.ts");
    expect(ambiguousOwnership?.previewLine).not.toMatch(/^src\/a\.ts\s+[-+]/);

    // 8. normalizeControlRequestDetails also refuses multi-file diffLines under a single path
    const normalizedMulti = normalizeControlRequestDetails({
      path: "src/a.ts",
      previewLine: "src/a.ts  + a2",
      diffLines: [
        { type: "diff", path: "src/a.ts", oldText: "a1", newText: "a2" },
        { type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" },
      ],
    });
    expect(normalizedMulti?.path).toBeUndefined();
    expect(normalizedMulti?.diffLines).toBeUndefined();
    expect(normalizedMulti?.formattedArgs).toContain("src/a.ts");
    expect(normalizedMulti?.formattedArgs).toContain("src/b.ts");
    expect(normalizedMulti?.formattedArgs).toContain("b2");
    expect(normalizedMulti?.previewLine).toBe("src/a.ts (+1 file)");
  });

  it("keeps concise collapsed previews for genuine single-file multi-hunk diffs while always exposing faithful formattedArgs", () => {
    const sameFileArray = extractControlRequestDetails(undefined, [
      { type: "diff", path: "src/a.ts", oldText: "a1", newText: "a2" },
      { type: "diff", path: "src/a.ts", oldText: "a3", newText: "a4" },
    ]);
    expect(sameFileArray?.path).toBeUndefined();
    expect(sameFileArray?.diffLines).toBeUndefined();
    expect(sameFileArray?.previewLine).toBe("src/a.ts  - a1");
    expect(sameFileArray?.formattedArgs).toContain("src/a.ts");
    expect(sameFileArray?.formattedArgs).toContain("a2");
    expect(sameFileArray?.formattedArgs).toContain("a4");

    const sameFileEdits = extractControlRequestDetails({
      path: "src/a.ts",
      edits: [
        { oldText: "a1", newText: "a2" },
        { path: "src/a.ts", oldText: "a3", newText: "a4" },
      ],
    });
    expect(sameFileEdits?.path).toBeUndefined();
    expect(sameFileEdits?.diffLines).toBeUndefined();
    expect(sameFileEdits?.previewLine).toBe("src/a.ts  - a1");
    expect(sameFileEdits?.formattedArgs).toContain("a2");
    expect(sameFileEdits?.formattedArgs).toContain("a4");

    const sameFilePatch = extractControlRequestDetails({
      patch: [
        "diff --git a/src/a.ts b/src/a.ts",
        "--- a/src/a.ts",
        "+++ b/src/a.ts",
        "@@ -1 +1 @@",
        "-a1",
        "+a2",
        "@@ -10 +10 @@",
        "-a3",
        "+a4",
      ].join("\n"),
    });
    expect(sameFilePatch?.path).toBeUndefined();
    expect(sameFilePatch?.diffLines).toBeUndefined();
    expect(sameFilePatch?.previewLine).toContain("src/a.ts");
    expect(sameFilePatch?.formattedArgs).toContain("+a2");
    expect(sameFilePatch?.formattedArgs).toContain("+a4");
  });

  it("never short-circuits across combined single-file diff sources and preserves genuine single-source mirrors", () => {
    // 1. rawInput.edits [A] + separate extraContent/toolCall.content [B]
    const editsPlusExtra = extractControlRequestDetails(
      { edits: [{ path: "src/a.ts", oldText: "a1", newText: "a2" }] },
      [{ type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" }],
    );
    expect(editsPlusExtra?.path).toBeUndefined();
    expect(editsPlusExtra?.diffLines).toBeUndefined();
    expect(editsPlusExtra?.formattedArgs).toContain("src/a.ts");
    expect(editsPlusExtra?.formattedArgs).toContain("a2");
    expect(editsPlusExtra?.formattedArgs).toContain("src/b.ts");
    expect(editsPlusExtra?.formattedArgs).toContain("b2");
    expect(editsPlusExtra?.previewLine).toBe("src/a.ts (+1 file)");

    // 2. rawInput.diff [A] + rawInput.edits [B]
    const diffPlusEdits = extractControlRequestDetails({
      diff: [{ path: "src/a.ts", oldText: "a1", newText: "a2" }],
      edits: [{ path: "src/b.ts", oldText: "b1", newText: "b2" }],
    });
    expect(diffPlusEdits?.path).toBeUndefined();
    expect(diffPlusEdits?.diffLines).toBeUndefined();
    expect(diffPlusEdits?.formattedArgs).toContain("src/a.ts");
    expect(diffPlusEdits?.formattedArgs).toContain("a2");
    expect(diffPlusEdits?.formattedArgs).toContain("src/b.ts");
    expect(diffPlusEdits?.formattedArgs).toContain("b2");
    expect(diffPlusEdits?.previewLine).toBe("src/a.ts (+1 file)");

    // 3. rawInput.patch [A] + rawInput.edits [B]
    const patchPlusEdits = extractControlRequestDetails({
      patch: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n-a1\n+a2",
      edits: [{ path: "src/b.ts", oldText: "b1", newText: "b2" }],
    });
    expect(patchPlusEdits?.path).toBeUndefined();
    expect(patchPlusEdits?.diffLines).toBeUndefined();
    expect(patchPlusEdits?.formattedArgs).toContain("src/a.ts");
    expect(patchPlusEdits?.formattedArgs).toContain("+a2");
    expect(patchPlusEdits?.formattedArgs).toContain("src/b.ts");
    expect(patchPlusEdits?.formattedArgs).toContain("b2");
    expect(patchPlusEdits?.previewLine).toBe("src/a.ts (+1 file)");

    // 4a. Direct old_string/new_string [A] + separate extraContent [B]
    const directPlusExtra = extractControlRequestDetails(
      { path: "src/a.ts", old_string: "a1", new_string: "a2" },
      [{ type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" }],
    );
    expect(directPlusExtra?.path).toBeUndefined();
    expect(directPlusExtra?.diffLines).toBeUndefined();
    expect(directPlusExtra?.formattedArgs).toContain("src/a.ts");
    expect(directPlusExtra?.formattedArgs).toContain("a2");
    expect(directPlusExtra?.formattedArgs).toContain("src/b.ts");
    expect(directPlusExtra?.formattedArgs).toContain("b2");
    expect(directPlusExtra?.previewLine).toBe("src/a.ts (+1 file)");

    // 4b. Direct old_string/new_string [A] + nested rawInput.content [B]
    const directPlusNestedContent = extractControlRequestDetails({
      path: "src/a.ts",
      old_string: "a1",
      new_string: "a2",
      content: [{ type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" }],
    });
    expect(directPlusNestedContent?.path).toBeUndefined();
    expect(directPlusNestedContent?.diffLines).toBeUndefined();
    expect(directPlusNestedContent?.formattedArgs).toContain("src/a.ts");
    expect(directPlusNestedContent?.formattedArgs).toContain("a2");
    expect(directPlusNestedContent?.formattedArgs).toContain("src/b.ts");
    expect(directPlusNestedContent?.formattedArgs).toContain("b2");
    expect(directPlusNestedContent?.previewLine).toBe("src/a.ts (+1 file)");

    // 5a. Same-file two distinct sources across sibling keys (diff + edits) never hides hunk2
    const sameFileDiffPlusEdits = extractControlRequestDetails({
      diff: [{ path: "src/a.ts", oldText: "a1", newText: "a2" }],
      edits: [{ path: "src/a.ts", oldText: "a3", newText: "a4" }],
    });
    expect(sameFileDiffPlusEdits?.path).toBeUndefined();
    expect(sameFileDiffPlusEdits?.diffLines).toBeUndefined();
    expect(sameFileDiffPlusEdits?.formattedArgs).toContain("src/a.ts");
    expect(sameFileDiffPlusEdits?.formattedArgs).toContain("a2");
    expect(sameFileDiffPlusEdits?.formattedArgs).toContain("a4");
    expect(sameFileDiffPlusEdits?.previewLine).toBe("src/a.ts (+other edits)");

    // 5b. Same-file two distinct sources across rawInput.edits + extraContent never hides hunk2
    const sameFileEditsPlusExtra = extractControlRequestDetails(
      { edits: [{ path: "src/a.ts", oldText: "a1", newText: "a2" }] },
      [{ type: "diff", path: "src/a.ts", oldText: "a3", newText: "a4" }],
    );
    expect(sameFileEditsPlusExtra?.path).toBeUndefined();
    expect(sameFileEditsPlusExtra?.diffLines).toBeUndefined();
    expect(sameFileEditsPlusExtra?.formattedArgs).toContain("src/a.ts");
    expect(sameFileEditsPlusExtra?.formattedArgs).toContain("a2");
    expect(sameFileEditsPlusExtra?.formattedArgs).toContain("a4");
    expect(sameFileEditsPlusExtra?.previewLine).toBe("src/a.ts (+other edits)");

    // 6. Single-file diffs keep concise collapsed previews while always emitting faithful formattedArgs
    const identicalMirror = extractControlRequestDetails(
      { path: "src/a.ts", old_string: "a1", new_string: "a2" },
      [{ type: "diff", path: "src/a.ts", oldText: "a1", newText: "a2" }],
    );
    expect(identicalMirror?.path).toBeUndefined();
    expect(identicalMirror?.diffLines).toBeUndefined();
    expect(identicalMirror?.previewLine).toBe("src/a.ts  - a1");
    expect(identicalMirror?.formattedArgs).toContain("src/a.ts");
    expect(identicalMirror?.formattedArgs).toContain("a2");

    const singleDirectOnly = extractControlRequestDetails({
      path: "src/a.ts",
      old_string: "a1",
      new_string: "a2",
    });
    expect(singleDirectOnly?.path).toBeUndefined();
    expect(singleDirectOnly?.diffLines).toBeUndefined();
    expect(singleDirectOnly?.previewLine).toBe("src/a.ts  - a1");
    expect(singleDirectOnly?.formattedArgs).toContain("src/a.ts");
    expect(singleDirectOnly?.formattedArgs).toContain("a2");

    const singleEditsMultiHunk = extractControlRequestDetails({
      edits: [
        { path: "src/a.ts", oldText: "a1", newText: "a2" },
        { path: "src/a.ts", oldText: "a3", newText: "a4" },
      ],
    });
    expect(singleEditsMultiHunk?.path).toBeUndefined();
    expect(singleEditsMultiHunk?.diffLines).toBeUndefined();
    expect(singleEditsMultiHunk?.previewLine).toBe("src/a.ts  - a1");
    expect(singleEditsMultiHunk?.formattedArgs).toContain("a2");
    expect(singleEditsMultiHunk?.formattedArgs).toContain("a4");
  });

  it("fails closed when command or shallow diff is paired with extra content, depth-limited subtrees, or unrendered fields", () => {
    // 1a. command + diff extraContent must never hide B under command-only view
    const commandPlusDiffContent = extractControlRequestDetails(
      { command: "npm test" },
      [{ type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" }],
    );
    expect(commandPlusDiffContent?.command).toBeUndefined();
    expect(commandPlusDiffContent?.path).toBeUndefined();
    expect(commandPlusDiffContent?.diffLines).toBeUndefined();
    expect(commandPlusDiffContent?.formattedArgs).toContain("npm test");
    expect(commandPlusDiffContent?.formattedArgs).toContain("src/b.ts");
    expect(commandPlusDiffContent?.formattedArgs).toContain("b2");
    expect(commandPlusDiffContent?.previewLine).toBe("npm test (+details)");

    // 1b. command + text extraContent must never hide extra text under command-only view
    const commandPlusTextContent = extractControlRequestDetails(
      { command: "npm test" },
      [{ type: "text", text: "extra B" }],
    );
    expect(commandPlusTextContent?.command).toBeUndefined();
    expect(commandPlusTextContent?.path).toBeUndefined();
    expect(commandPlusTextContent?.diffLines).toBeUndefined();
    expect(commandPlusTextContent?.formattedArgs).toContain("npm test");
    expect(commandPlusTextContent?.formattedArgs).toContain("extra B");
    expect(commandPlusTextContent?.previewLine).toBe("npm test (+details)");

    // 1c. command + sibling diff/extra field in rawInput must never hide B
    const commandPlusSiblingEdits = extractControlRequestDetails({
      command: "npm test",
      edits: [{ path: "src/b.ts", oldText: "b1", newText: "b2" }],
    });
    expect(commandPlusSiblingEdits?.command).toBeUndefined();
    expect(commandPlusSiblingEdits?.path).toBeUndefined();
    expect(commandPlusSiblingEdits?.diffLines).toBeUndefined();
    expect(commandPlusSiblingEdits?.formattedArgs).toContain("npm test");
    expect(commandPlusSiblingEdits?.formattedArgs).toContain("src/b.ts");
    expect(commandPlusSiblingEdits?.formattedArgs).toContain("b2");

    // 2a. Shallow diff A + deeply nested / depth-limited B in rawInput
    const shallowPlusDeepInput = extractControlRequestDetails({
      edits: [{ path: "src/a.ts", oldText: "a1", newText: "a2" }],
      nested: {
        l1: {
          l2: {
            l3: {
              l4: {
                l5: { path: "src/b.ts", oldText: "b1", newText: "b2" },
              },
            },
          },
        },
      },
    });
    expect(shallowPlusDeepInput?.path).toBeUndefined();
    expect(shallowPlusDeepInput?.diffLines).toBeUndefined();
    expect(shallowPlusDeepInput?.command).toBeUndefined();
    expect(shallowPlusDeepInput?.formattedArgs).toContain("src/a.ts");
    expect(shallowPlusDeepInput?.formattedArgs).toContain("a2");
    expect(shallowPlusDeepInput?.formattedArgs).toContain("src/b.ts");
    expect(shallowPlusDeepInput?.formattedArgs).toContain("b2");

    // 2b. Shallow diff A + deeply nested / depth-limited B inside known diff/edits container
    const shallowPlusDeepKnownContainer = extractControlRequestDetails({
      edits: [
        { path: "src/a.ts", oldText: "a1", newText: "a2" },
        {
          diff: {
            diff: {
              diff: {
                diff: { path: "src/b.ts", oldText: "b1", newText: "b2" },
              },
            },
          },
        },
      ],
    });
    expect(shallowPlusDeepKnownContainer?.path).toBeUndefined();
    expect(shallowPlusDeepKnownContainer?.diffLines).toBeUndefined();
    expect(shallowPlusDeepKnownContainer?.formattedArgs).toContain("src/a.ts");
    expect(shallowPlusDeepKnownContainer?.formattedArgs).toContain("src/b.ts");
    expect(shallowPlusDeepKnownContainer?.formattedArgs).toContain("b2");

    // 2c. Shallow diff A + deeply nested / depth-limited B in extraContent
    const shallowPlusDeepExtra = extractControlRequestDetails(
      { edits: [{ path: "src/a.ts", oldText: "a1", newText: "a2" }] },
      [[[[[{ type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" }]]]]],
    );
    expect(shallowPlusDeepExtra?.path).toBeUndefined();
    expect(shallowPlusDeepExtra?.diffLines).toBeUndefined();
    expect(shallowPlusDeepExtra?.command).toBeUndefined();
    expect(shallowPlusDeepExtra?.formattedArgs).toContain("src/a.ts");
    expect(shallowPlusDeepExtra?.formattedArgs).toContain("a2");
    expect(shallowPlusDeepExtra?.formattedArgs).toContain("src/b.ts");
    expect(shallowPlusDeepExtra?.formattedArgs).toContain("b2");

    // 3. Single-file diff A + non-diff extraContent must never hide extra text
    const diffPlusTextExtra = extractControlRequestDetails(
      { path: "src/a.ts", old_string: "a1", new_string: "a2" },
      [{ type: "text", text: "extra note B" }],
    );
    expect(diffPlusTextExtra?.path).toBeUndefined();
    expect(diffPlusTextExtra?.diffLines).toBeUndefined();
    expect(diffPlusTextExtra?.command).toBeUndefined();
    expect(diffPlusTextExtra?.formattedArgs).toContain("src/a.ts");
    expect(diffPlusTextExtra?.formattedArgs).toContain("a2");
    expect(diffPlusTextExtra?.formattedArgs).toContain("extra note B");

    // 3b. normalizeControlRequestDetails never lets command shadow formattedArgs or ambiguous diffLines
    const normalizedCmdAndMulti = normalizeControlRequestDetails({
      command: "npm test",
      diffLines: [
        { type: "diff", path: "src/a.ts", oldText: "a1", newText: "a2" },
        { type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" },
      ],
    });
    expect(normalizedCmdAndMulti?.command).toBeUndefined();
    expect(normalizedCmdAndMulti?.diffLines).toBeUndefined();
    expect(normalizedCmdAndMulti?.formattedArgs).toContain("npm test");
    expect(normalizedCmdAndMulti?.formattedArgs).toContain("src/b.ts");

    // 4. Pure command and pure single-file diff keep concise 1-line previews and faithful formattedArgs
    const pureCommand = extractControlRequestDetails({ command: "npm test" });
    expect(pureCommand?.command).toBeUndefined();
    expect(pureCommand?.previewLine).toBe("npm test");
    expect(JSON.parse(pureCommand!.formattedArgs!)).toEqual({ command: "npm test" });

    const pureCommandEmptyExtra = extractControlRequestDetails({ command: "npm test" }, []);
    expect(pureCommandEmptyExtra?.command).toBeUndefined();
    expect(pureCommandEmptyExtra?.previewLine).toBe("npm test");
    expect(JSON.parse(pureCommandEmptyExtra!.formattedArgs!)).toEqual({
      rawInput: { command: "npm test" },
      content: [],
    });

    const pureSingleDiff = extractControlRequestDetails(
      { path: "src/a.ts", old_string: "a1", new_string: "a2" },
      [{ type: "diff", path: "src/a.ts", oldText: "a1", newText: "a2" }],
    );
    expect(pureSingleDiff?.path).toBeUndefined();
    expect(pureSingleDiff?.diffLines).toBeUndefined();
    expect(pureSingleDiff?.previewLine).toBe("src/a.ts  - a1");
    expect(JSON.parse(pureSingleDiff!.formattedArgs!)).toEqual({
      rawInput: { path: "src/a.ts", old_string: "a1", new_string: "a2" },
      content: [{ type: "diff", path: "src/a.ts", oldText: "a1", newText: "a2" }],
    });
  });

  it("preserves unconsumed scalar fields across rawInput and extraContent by failing closed to combined details", () => {
    // 1. Reviewer's exact repro: rawInput { replace_all: true } + notes.md diff in toolCall.content
    const replaceAllPlusExtraDiff = extractControlRequestDetails(
      { replace_all: true },
      [{ type: "diff", path: "notes.md", oldText: "a", newText: "b" }],
    );
    expect(replaceAllPlusExtraDiff?.path).toBeUndefined();
    expect(replaceAllPlusExtraDiff?.diffLines).toBeUndefined();
    expect(replaceAllPlusExtraDiff?.command).toBeUndefined();
    expect(replaceAllPlusExtraDiff?.formattedArgs).toContain('"replace_all": true');
    expect(replaceAllPlusExtraDiff?.formattedArgs).toContain("notes.md");
    expect(replaceAllPlusExtraDiff?.previewLine).toBe("notes.md (+details)");

    // 2. Falsy boolean scalar replace_all: false in rawInput + diff in toolCall.content
    const replaceAllFalsePlusExtraDiff = extractControlRequestDetails(
      { replace_all: false },
      [{ type: "diff", path: "notes.md", oldText: "a", newText: "b" }],
    );
    expect(replaceAllFalsePlusExtraDiff?.path).toBeUndefined();
    expect(replaceAllFalsePlusExtraDiff?.diffLines).toBeUndefined();
    expect(replaceAllFalsePlusExtraDiff?.formattedArgs).toContain('"replace_all": false');
    expect(replaceAllFalsePlusExtraDiff?.formattedArgs).toContain("notes.md");

    // 3. Inline single-file edit with replace_all: true
    const inlineReplaceAll = extractControlRequestDetails({
      path: "notes.md",
      old_string: "a",
      new_string: "b",
      replace_all: true,
    });
    expect(inlineReplaceAll?.path).toBeUndefined();
    expect(inlineReplaceAll?.diffLines).toBeUndefined();
    expect(inlineReplaceAll?.formattedArgs).toContain('"replace_all": true');
    expect(inlineReplaceAll?.formattedArgs).toContain("notes.md");

    // 4. Inline single-file edit with falsy numeric scalar line: 0
    const inlineZeroLine = extractControlRequestDetails({
      path: "notes.md",
      old_string: "a",
      new_string: "b",
      line: 0,
    });
    expect(inlineZeroLine?.path).toBeUndefined();
    expect(inlineZeroLine?.diffLines).toBeUndefined();
    expect(inlineZeroLine?.formattedArgs).toContain('"line": 0');
    expect(inlineZeroLine?.formattedArgs).toContain("notes.md");

    // 5. Command with boolean scalar recursive: true
    const cmdRecursive = extractControlRequestDetails({
      command: "rm file",
      recursive: true,
    });
    expect(cmdRecursive?.command).toBeUndefined();
    expect(cmdRecursive?.path).toBeUndefined();
    expect(cmdRecursive?.diffLines).toBeUndefined();
    expect(cmdRecursive?.formattedArgs).toContain("rm file");
    expect(cmdRecursive?.formattedArgs).toContain('"recursive": true');
    expect(cmdRecursive?.previewLine).toBe("rm file (+details)");

    // 6. Extra scalar field inside extraContent alongside single-file edit
    const extraContentScalar = extractControlRequestDetails(
      { path: "notes.md", old_string: "a", new_string: "b" },
      [{ type: "diff", path: "notes.md", oldText: "a", newText: "b", replace_all: true }],
    );
    expect(extraContentScalar?.path).toBeUndefined();
    expect(extraContentScalar?.diffLines).toBeUndefined();
    expect(extraContentScalar?.formattedArgs).toContain('"replace_all": true');
    expect(extraContentScalar?.formattedArgs).toContain("notes.md");

    // 7. Pure single-file edit and pure command keep concise collapsed previews and faithful formattedArgs
    const pureEdit = extractControlRequestDetails({
      path: "notes.md",
      old_string: "a",
      new_string: "b",
    });
    expect(pureEdit?.path).toBeUndefined();
    expect(pureEdit?.diffLines).toBeUndefined();
    expect(pureEdit?.previewLine).toBe("notes.md  - a");
    expect(JSON.parse(pureEdit!.formattedArgs!)).toEqual({
      path: "notes.md",
      old_string: "a",
      new_string: "b",
    });

    const pureCmd = extractControlRequestDetails({ command: "npm test" });
    expect(pureCmd?.command).toBeUndefined();
    expect(pureCmd?.previewLine).toBe("npm test");
    expect(JSON.parse(pureCmd!.formattedArgs!)).toEqual({ command: "npm test" });
  });

  it("invariant: every key and every array element of rawInput and extraContent is preserved in formattedArgs", () => {
    const assertEveryKeyAndElementPresent = (text: string, value: unknown): void => {
      if (value === undefined) return;
      if (value === null || typeof value !== "object") {
        expect(text).toContain(JSON.stringify(value));
        return;
      }
      if (Array.isArray(value)) {
        for (const item of value) {
          assertEveryKeyAndElementPresent(text, item);
        }
        return;
      }
      for (const [key, entry] of Object.entries(value)) {
        if (entry === undefined) continue;
        expect(text).toContain(JSON.stringify(key));
        assertEveryKeyAndElementPresent(text, entry);
      }
    };

    const trickyPayloads: ReadonlyArray<{
      name: string;
      rawInput: unknown;
      extraContent?: unknown;
      expectedPreview?: string;
    }> = [
      {
        name: "multi-file content diffs",
        rawInput: undefined,
        extraContent: [
          { type: "diff", path: "src/a.ts", oldText: "a1", newText: "a2" },
          { type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" },
        ],
        expectedPreview: "src/a.ts (+1 file)",
      },
      {
        name: "combined edits[A] + content[B]",
        rawInput: { edits: [{ path: "src/a.ts", oldText: "a1", newText: "a2" }] },
        extraContent: [{ type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" }],
        expectedPreview: "src/a.ts (+1 file)",
      },
      {
        name: "combined diff[A] + edits[B]",
        rawInput: {
          diff: [{ path: "src/a.ts", oldText: "a1", newText: "a2" }],
          edits: [{ path: "src/b.ts", oldText: "b1", newText: "b2" }],
        },
        expectedPreview: "src/a.ts (+1 file)",
      },
      {
        name: "command + content[B]",
        rawInput: { command: "npm test" },
        extraContent: [{ type: "diff", path: "src/b.ts", oldText: "b1", newText: "b2" }],
        expectedPreview: "npm test (+details)",
      },
      {
        name: "shallow A + deeply nested B",
        rawInput: {
          edits: [{ path: "src/a.ts", oldText: "a1", newText: "a2" }],
          nested: { l1: { l2: { l3: { l4: { l5: { path: "src/b.ts", oldText: "b1", newText: "b2" } } } } } },
        },
      },
      {
        name: "replace_all true + content diff",
        rawInput: { replace_all: true },
        extraContent: [{ type: "diff", path: "notes.md", oldText: "a", newText: "b" }],
        expectedPreview: "notes.md (+details)",
      },
      {
        name: "positional arguments [false, 0, 7] + content diff",
        rawInput: { arguments: [false, 0, 7] },
        extraContent: [{ type: "diff", path: "notes.md", oldText: "a", newText: "b" }],
        expectedPreview: "notes.md (+details)",
      },
      {
        name: "positional arguments [false] + content diff",
        rawInput: { arguments: [false] },
        extraContent: [{ type: "diff", path: "notes.md", oldText: "a", newText: "b" }],
        expectedPreview: "notes.md (+details)",
      },
      {
        name: "positional arguments [0] + content diff",
        rawInput: { arguments: [0] },
        extraContent: [{ type: "diff", path: "notes.md", oldText: "a", newText: "b" }],
        expectedPreview: "notes.md (+details)",
      },
      {
        name: "positional arguments [7] + content diff",
        rawInput: { arguments: [7] },
        extraContent: [{ type: "diff", path: "notes.md", oldText: "a", newText: "b" }],
        expectedPreview: "notes.md (+details)",
      },
      {
        name: "rawInput diff + extraContent [true]",
        rawInput: { path: "notes.md", old_string: "a", new_string: "b" },
        extraContent: [true],
        expectedPreview: "notes.md (+details)",
      },
      {
        name: "rawInput diff + extraContent [0, false, null]",
        rawInput: { path: "notes.md", old_string: "a", new_string: "b" },
        extraContent: [0, false, null],
        expectedPreview: "notes.md (+details)",
      },
      {
        name: "command + empty extra key",
        rawInput: { command: "npm test", cwd: "" },
        expectedPreview: "npm test (+details)",
      },
      {
        name: "edit + null extra key",
        rawInput: { path: "notes.md", old_string: "a", new_string: "b", scope: null },
        expectedPreview: "notes.md (+details)",
      },
    ];

    for (const fixture of trickyPayloads) {
      const details = extractControlRequestDetails(fixture.rawInput, fixture.extraContent);
      expect(details?.path, fixture.name).toBeUndefined();
      expect(details?.diffLines, fixture.name).toBeUndefined();
      expect(details?.command, fixture.name).toBeUndefined();
      expect(details?.formattedArgs, fixture.name).toBeTruthy();
      if (fixture.expectedPreview) {
        expect(details?.previewLine, fixture.name).toBe(fixture.expectedPreview);
      }
      assertEveryKeyAndElementPresent(details!.formattedArgs!, fixture.rawInput);
      assertEveryKeyAndElementPresent(details!.formattedArgs!, fixture.extraContent);
    }

    // normalizeControlRequestDetails never lets command or diffLines shadow formattedArgs.
    const normalizedWithBoth = normalizeControlRequestDetails({
      command: "npm test",
      formattedArgs: JSON.stringify({ command: "npm test", extra: true }, null, 2),
    });
    expect(normalizedWithBoth?.command).toBeUndefined();
    expect(normalizedWithBoth?.diffLines).toBeUndefined();
    expect(normalizedWithBoth?.formattedArgs).toContain("npm test");
    expect(normalizedWithBoth?.formattedArgs).toContain("extra");

    // Explicit empty/null fields are preserved verbatim without inventing absent ones.
    const cmdPlusEmptyContent = extractControlRequestDetails({ command: "ls" }, []);
    expect(cmdPlusEmptyContent?.previewLine).toBe("ls");
    expect(JSON.parse(cmdPlusEmptyContent!.formattedArgs!)).toEqual({
      rawInput: { command: "ls" },
      content: [],
    });

    const nullRawPlusContent = extractControlRequestDetails(null, [
      { type: "diff", path: "second.md", oldText: "a", newText: "b" },
    ]);
    expect(JSON.parse(nullRawPlusContent!.formattedArgs!)).toEqual({
      rawInput: null,
      content: [{ type: "diff", path: "second.md", oldText: "a", newText: "b" }],
    });

    const emptyObjPlusNullContent = extractControlRequestDetails({}, null);
    expect(JSON.parse(emptyObjPlusNullContent!.formattedArgs!)).toEqual({
      rawInput: {},
      content: null,
    });

    const rawOnly = extractControlRequestDetails({ command: "ls" }, undefined);
    expect(JSON.parse(rawOnly!.formattedArgs!)).toEqual({ command: "ls" });

    const contentOnly = extractControlRequestDetails(undefined, [
      { type: "diff", path: "second.md", oldText: "a", newText: "b" },
    ]);
    expect(JSON.parse(contentOnly!.formattedArgs!)).toEqual([
      { type: "diff", path: "second.md", oldText: "a", newText: "b" },
    ]);

    expect(extractControlRequestDetails(undefined, undefined)).toBeUndefined();
  });
});

function request(
  overrides: Partial<ControlRequestEntry>,
): ControlRequestEntry {
  return {
    allowedActions: ["read"],
    answering: false,
    audience: "user",
    instructions: "",
    key: "request",
    metadata: {},
    purpose: "task_wait",
    receivedAt: 1,
    requestId: "request",
    resolution: null,
    sessionId: "s1",
    targetId: null,
    ...overrides,
  };
}
