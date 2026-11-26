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
