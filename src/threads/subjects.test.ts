import { describe, expect, it } from "vitest";
import { elementOfKey, subjectFilter, validateSubject } from "./subjects";

const fileId = "file_" + "a".repeat(32);
const file = { fileId,
  kind: "file", v: 1, path: "/workspace/docs/plan.md", startLine: 1, endLine: 3,
  block: "paragraph", anchor: "Intro\n\tDetails", quote: "Details",
};
const range = { fileId,
  kind: "file_range", v: 1, path: "./docs//./plan.md/", quote: "🙂",
  range: { startLine: 1, endLine: 1, startColumn: 0, endColumn: 2 },
};

describe("Comment thread subjects", () => {
  it.each([["task", "taskId"], ["decision", "decisionId"]])("uses the stored %s id without accepting a caller's project or title", (kind, field) => {
    const input = { kind, v: 1, [field]: "  object-7  " };
    expect(validateSubject(input)).toEqual({
      kind, version: 1, key: "object-7", value: { ...input, [field]: "object-7" },
      projectId: null, taskId: null, decisionId: null, [field]: "object-7",
    });
    expect(subjectFilter({ kind, [field]: input[field] })).toEqual([kind, "object-7"]);
    expect(subjectFilter(input)).toEqual([kind, "object-7"]);
    for (const invalid of [null, true, 1, " ", "a\u0085b", "a".repeat(129), "\ud800"]) {
      expect(() => validateSubject({ ...input, [field]: invalid })).toThrow();
    }
    expect(() => validateSubject({ ...input, projectId: "elsewhere" })).toThrow(/unknown fields/);
    expect(() => subjectFilter({ ...input, title: "changed" })).toThrow(/unknown fields/);
  });

  const shown = { kind: "element", v: 1, owner: "acme.boards", elementId: "one:sketch:a/b", projectId: "p", title: " A sketch ", link: "lens://project/p/sketch/a/b" };

  it("takes what a plugin shows, and knows it by project, owner and the owner's own name for it", () => {
    const { key, projectId, value } = validateSubject(shown);
    expect([projectId, value]).toEqual(["p", { ...shown, title: "A sketch" }]);
    expect(elementOfKey(key)).toEqual({ projectId: "p", owner: "acme.boards", elementId: "one:sketch:a/b" });
    const { title: _title, link: _link, ...filter } = shown;
    expect(subjectFilter(filter)).toEqual(["element", key]);
    // Neither the title nor the link makes it another one. Project, owner and name do.
    expect(validateSubject({ ...shown, title: "Renamed", link: "lens://elsewhere" }).key).toBe(key);
    const others = [{ projectId: "q" }, { owner: "acme.other" }, { elementId: "one:sketch:a" }].map(other => validateSubject({ ...shown, ...other }).key);
    expect(new Set([key, ...others]).size).toBe(4);
  });

  it.each([
    { owner: "" }, { owner: "a b" }, { owner: 1 }, { elementId: "" }, { elementId: " a" }, { elementId: "a\nb" }, { elementId: "x".repeat(513) },
    { elementId: "€".repeat(400) }, { projectId: undefined }, { projectId: "a/b" }, { title: " " }, { title: "x".repeat(201) }, { title: "a\nb" },
    { link: "https://example.org" }, { link: "lens://a b" }, { link: 'lens://a"b' }, { link: "" }, { v: 2 }, { extra: 1 },
  ])("refuses an element with %j", (bad) => {
    expect(() => validateSubject({ ...shown, ...bad })).toThrow();
  });

  it("refuses a stored key that it did not write", () => {
    for (const bad of [null, "", "a", "[]", '["p","acme.boards"]', '["p", "acme.boards", "x"]', '["p","acme.boards",""]', '["p","acme.boards","x",1]']) {
      expect(() => elementOfKey(bad)).toThrow();
    }
  });

  it("refuses unknown kinds, versions and incomplete subjects", () => {
    for (const invalid of [null, [], "text", {}, { kind: "email", v: 1 }, { kind: "task", v: 1 },
      { kind: "decision", decisionId: "a" }, { ...file, v: true }, { ...range, v: 2 }, { ...file, v: "1" }]) {
      expect(() => validateSubject(invalid)).toThrow();
    }
    expect(() => subjectFilter(null)).toThrow();
    expect(() => subjectFilter({ kind: "email" })).toThrow();
  });

  it("captures UTF-16 columns and multiline context under the same file ID as the filter", () => {
    const input = {
      ...range, projectId: "  team_1 ", revision: "tag:v1", resourceId: "  ref  ", language: "text/md",
      before: "  \n", after: "", headingPath: ["  Overview ", "Subheading"], contentHash: "sha256:abc==",
    };
    const result = validateSubject(input);
    expect(result.value).toEqual({
      ...input, path: "docs/plan.md", projectId: "team_1", resourceId: "ref", headingPath: ["Overview", "Subheading"],
    });
    expect(result.projectId).toBe("team_1");
    expect(result.key).toBe(fileId);
    expect(subjectFilter({ kind: range.kind, fileId })).toEqual([range.kind, result.key]);
    expect(validateSubject(range).key).toBe(fileId);
    expect(subjectFilter({ kind: range.kind, fileId })).toEqual([range.kind, fileId]);
    expect(() => subjectFilter(range)).toThrow(/unknown fields/);
  });

  it.each(["./C:/x", ".//c:/x", "docs/./C:x", "../x", "a/b/../x", "//host/x", "/x", "a\\b", "./", "x\n", "a".repeat(1025)])(
    "rejects an invalid relative path for both capture and listing (%#)", path => {
      expect(() => validateSubject({ ...range, path })).toThrow();
      expect(() => subjectFilter({ kind: range.kind, path })).toThrow();
    },
  );

  it("keeps whole-line selections and validates all optional range fields", () => {
    expect(validateSubject({ ...range, range: { startLine: 3, endLine: 3 }, path: "notes:v2.md" }).key).toBe(fileId);
    for (const change of [
      { range: { startLine: 1, endLine: 2, endColumn: 0 } }, { range: { ...range.range, endLine: 10_000_001 } },
      { range: { ...range.range, startLine: 0 } }, { range: { ...range.range, startColumn: 3 } },
      { range: { ...range.range, endColumn: 1_000_001 } }, { range: { ...range.range, startLine: 1.5 } },
      { range: { ...range.range, size: 2 } }, { range: [] }, { projectId: ".." }, { resourceId: 4 },
      { revision: "bad revision" }, { language: " bad" }, { contentHash: "invalid" }, { before: "a".repeat(501) },
      { quote: " " }, { quote: "a\r" }, { quote: "a".repeat(4001) }, { headingPath: ["a\t"] },
      { headingPath: [""] }, { headingPath: ["a".repeat(201)] }, { headingPath: Array(13).fill("a") },
      { context: {} },
    ]) expect(() => validateSubject({ ...range, ...change })).toThrow();
  });

  it("keeps captured file blocks and only allows a source digest on explicit list items", () => {
    const digest = "sha256:" + "a".repeat(64);
    const item = { ...file, block: "list_item", contentHash: digest, projectId: "team" };
    expect(validateSubject(item)).toMatchObject({ key: fileId, projectId: "team", value: item });
    for (const block of ["component", "table", "list", "heading", "code", "image", "blockquote", "html", "rule", "math", "block"]) {
      expect(validateSubject({ ...file, block }).value).toEqual({ ...file, block });
    }
    for (const change of [
      { path: "relative" }, { path: "/a//b" }, { path: "/a/../b" }, { path: "/a/." }, { path: "/a\u0000" },
      { startLine: 4 }, { endLine: 0 }, { block: "widget" }, { quote: "" }, { anchor: " " },
      { anchor: "x".repeat(6001) }, { quote: "x".repeat(2001) }, { projectId: "a/b" },
      { contentHash: digest }, { block: "list_item", contentHash: "sha256:abc" },
    ]) expect(() => validateSubject({ ...file, ...change })).toThrow();
    for (const kind of ["file", "file_mark"]) {
      expect(subjectFilter({ kind, fileId })).toEqual([kind, fileId]);
      expect(() => subjectFilter({ kind, path: file.path, projectId: "team" })).toThrow();
    }
    expect(() => validateSubject({ ...file, kind: "file_mark" })).toThrow();
  });

  it("validates optional revision commit and branch on file captures", () => {
    const withRev = { ...file, revision: { commit: "A1B2C3D4E5", branch: "feat/demo" } };
    expect(validateSubject(withRev).value).toEqual({ ...file, revision: { commit: "a1b2c3d4e5", branch: "feat/demo" } });
    const commitOnly = { ...file, revision: { commit: "1234567" } };
    expect(validateSubject(commitOnly).value).toEqual(commitOnly);
    for (const revision of [
      "abc1234",
      {},
      { commit: "xyz" },
      { commit: "1234567", branch: "bad branch" },
      { commit: "1234567", extra: true },
    ]) expect(() => validateSubject({ ...file, revision })).toThrow();
  });

  it("applies the 16 KiB cap to canonical UTF-8 JSON, counting Unicode characters separately", () => {
    const base = { ...file, path: undefined, anchor: "" };
    const remaining = 16 * 1024 - new TextEncoder().encode(JSON.stringify(base)).length;
    const anchor = "🙂".repeat(Math.floor(remaining / 4)) + "x".repeat(remaining % 4);
    const subject = { ...file, anchor };
    expect(validateSubject(subject).value).toEqual(subject);
    expect(() => validateSubject({ ...file, anchor: anchor + "x" })).toThrow(/16384 bytes/);
  });
});
