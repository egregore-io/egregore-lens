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
  it("handles mixed structured diff object/array and string patch without throwing", () => {
    const objAndPatch = extractControlRequestDetails({
      path: "src/a.ts",
      diff: { oldText: "a", newText: "b" },
      patch: "- x\n+ y",
    });
    expect(objAndPatch?.path).toBe("src/a.ts");
    expect(objAndPatch?.diffLines).toEqual([
      { kind: "del", text: "- a" },
      { kind: "add", text: "+ b" },
    ]);

    const malformedDiffAndPatch = extractControlRequestDetails({
      path: "src/b.ts",
      diff: { unrelated: 1 },
      patch: "- old\n+ new",
    });
    expect(malformedDiffAndPatch?.diffLines).toEqual([
      { kind: "del", text: "- old" },
      { kind: "add", text: "+ new" },
    ]);

    const stringDiffAndStructuredPatch = extractControlRequestDetails({
      path: "src/c.ts",
      diff: "- left\n+ right",
      patch: [{ type: "diff", oldText: "p1", newText: "p2" }],
    });
    expect(stringDiffAndStructuredPatch?.diffLines).toEqual([
      { kind: "del", text: "- left" },
      { kind: "add", text: "+ right" },
    ]);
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
    expect(details?.path).toBe("src/file.rs");
    expect(details?.diffLines).toEqual([
      { kind: "del", text: "- fn old()" },
      { kind: "add", text: "+ fn new()" },
      { kind: "del", text: "- remove_me" },
      { kind: "add", text: "+ add_me" },
      { kind: "add", text: "+ created line" },
    ]);
  });

  it("handles non-string oldText/newText/old_string/new_string safely", () => {
    const mixedAliases = extractControlRequestDetails({
      path: "src/alias.ts",
      old_string: 42,
      oldText: "old_line",
      new_string: { obj: true },
      newText: "new_line",
    });
    expect(mixedAliases?.diffLines).toEqual([
      { kind: "del", text: "- old_line" },
      { kind: "add", text: "+ new_line" },
    ]);

    const onlyNonStrings = extractControlRequestDetails({
      path: "src/nonstring.ts",
      oldText: { bad: 1 },
      newText: 99,
    });
    expect(onlyNonStrings?.diffLines).toBeUndefined();
    expect(onlyNonStrings?.formattedArgs).toContain('"bad": 1');
  });

  it("handles rawInput patch alongside structured content blocks without crashing", () => {
    const withPatchAndContent = extractControlRequestDetails(
      { patch: "- fromPatch\n+ toPatch", content: [{ type: "diff", path: "src/x.ts", oldText: "a", newText: "b" }] },
      [{ type: "diff", path: "src/y.ts", oldText: "c", newText: "d" }],
    );
    expect(withPatchAndContent?.diffLines).toEqual([
      { kind: "del", text: "- fromPatch" },
      { kind: "add", text: "+ toPatch" },
    ]);

    const fallbackToContent = extractControlRequestDetails(
      { diff: { broken: true } },
      [{ type: "diff", path: "src/y.ts", oldText: "c", newText: "d" }, null, 12],
    );
    expect(fallbackToContent?.path).toBe("src/y.ts");
    expect(fallbackToContent?.diffLines).toEqual([
      { kind: "del", text: "- c" },
      { kind: "add", text: "+ d" },
    ]);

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

  it("keeps genuine single-file multi-hunk diffs crisp under that single filename", () => {
    const sameFileArray = extractControlRequestDetails(undefined, [
      { type: "diff", path: "src/a.ts", oldText: "a1", newText: "a2" },
      { type: "diff", path: "src/a.ts", oldText: "a3", newText: "a4" },
    ]);
    expect(sameFileArray?.path).toBe("src/a.ts");
    expect(sameFileArray?.diffLines).toEqual([
      { kind: "del", text: "- a1" },
      { kind: "add", text: "+ a2" },
      { kind: "del", text: "- a3" },
      { kind: "add", text: "+ a4" },
    ]);
    expect(sameFileArray?.formattedArgs).toBeUndefined();

    const sameFileEdits = extractControlRequestDetails({
      path: "src/a.ts",
      edits: [
        { oldText: "a1", newText: "a2" },
        { path: "src/a.ts", oldText: "a3", newText: "a4" },
      ],
    });
    expect(sameFileEdits?.path).toBe("src/a.ts");
    expect(sameFileEdits?.diffLines).toEqual([
      { kind: "del", text: "- a1" },
      { kind: "add", text: "+ a2" },
      { kind: "del", text: "- a3" },
      { kind: "add", text: "+ a4" },
    ]);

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
    expect(sameFilePatch?.path).toBe("src/a.ts");
    expect(sameFilePatch?.diffLines?.some((line) => line.text === "+a2")).toBe(true);
    expect(sameFilePatch?.diffLines?.some((line) => line.text === "+a4")).toBe(true);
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
