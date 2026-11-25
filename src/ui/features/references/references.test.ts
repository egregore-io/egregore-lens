import { describe, expect, it } from "vitest";
import {
  describeReference,
  openReference,
  REFERENCE_LINK_LIMIT,
  referenceCandidateCount,
  referenceFor,
  referenceFromHref,
  registerReferenceKind,
  scanReferences,
  type ReferenceKind,
} from "./references";

const texts = (text: string, limit?: number) => scanReferences(text, limit).map((span) => text.slice(span.start, span.end));

describe("references", () => {
  it("recognises a ticket or an absolute file path as a whole token", () => {
    expect(referenceFor("T-24")).toEqual({ kind: "ticket", text: "T-24", value: "T-24", alias: "T-24" });
    expect(referenceFor("/home/earl/Projects/lens/src/app.ts:12")).toEqual({
      kind: "path", text: "/home/earl/Projects/lens/src/app.ts:12", value: "/home/earl/Projects/lens/src/app.ts", path: "/home/earl/Projects/lens/src/app.ts", line: 12,
    });
    for (const other of ["T-0", "TR-3", "TH-1", "D-2", "t-24", "src/app.ts", "/api/v1/users", "/home/a b.md", "T-24x"]) {
      expect(referenceFor(other)).toBeNull();
    }
  });

  it("finds tickets in prose, not in other kinds, word parts, URLs, paths, addresses or file names", () => {
    expect(texts("See T-24, (T-7) and T-11. Blocked by T-12: waiting.")).toEqual(["T-24", "T-7", "T-11", "T-12"]);
    expect(texts("TR-5 TH-6 D-7 AT-T-8 T-9a https://example.org/issues/T-23 example.test/T-1 /home/earl/T-2/x.md ops@T-3.example T-4.md")).toEqual([]);
  });

  it("stops at its limit, whatever the kinds return, without spreading them into one call", () => {
    const body = "T-1 ".repeat(131072);
    expect(scanReferences(body)).toHaveLength(REFERENCE_LINK_LIMIT);
    expect(scanReferences(body, 3)).toHaveLength(3);
    const greedy: ReferenceKind = {
      id: "demo.greedy",
      exact: (token) => (token === "#g" ? { kind: "demo.greedy", text: "#g", value: "g" } : null),
      // Ignores the limit on purpose.
      scan: (text) => [...text.matchAll(/#g/g)].map((match) => ({
        start: match.index ?? 0, end: (match.index ?? 0) + 2, ref: { kind: "demo.greedy", text: "#g", value: "g" },
      })),
    };
    const remove = registerReferenceKind(greedy);
    try {
      const mixed = "#g T-1 ".repeat(200000);
      const spans = scanReferences(mixed);
      expect(spans.length).toBeLessThanOrEqual(REFERENCE_LINK_LIMIT);
      // In order, and nothing skipped before the last one kept.
      expect(spans.slice(0, 4).map((span) => span.ref.text)).toEqual(["#g", "T-1", "#g", "T-1"]);
    } finally {
      remove();
    }
  });

  it("a registered kind is found, reads back and opens through the one registry; removed, it is plain text again", () => {
    const opened: string[] = [];
    const remove = registerReferenceKind({
      id: "demo.agent",
      exact: (token) => (/^@alpha$/.test(token.trim()) ? { kind: "demo.agent", text: token.trim(), value: "alpha" } : null),
      scan: (text) => [...text.matchAll(/(?<![\w@])@alpha(?![\w-])/g)].map((match) => ({
        start: match.index ?? 0, end: (match.index ?? 0) + match[0].length,
        ref: { kind: "demo.agent", text: match[0], value: "alpha" },
      })),
      open: (ref) => { opened.push(ref.value); },
      describe: () => "alpha, online",
    });
    expect(scanReferences("ask @alpha about T-2").map((span) => span.ref.kind)).toEqual(["demo.agent", "ticket"]);
    const ref = referenceFromHref("#lens-ref:demo.agent:%40alpha")!;
    expect(ref).toEqual({ kind: "demo.agent", text: "@alpha", value: "alpha" });
    expect(openReference(ref, {})).toBe(true);
    expect(opened).toEqual(["alpha"]);
    expect(describeReference(ref)).toBe("alpha, online");
    // One owner per kind; ids are checked.
    expect(() => registerReferenceKind({ id: "demo.agent", exact: () => null })).toThrow(/already registered/);
    expect(() => registerReferenceKind({ id: "bad id!", exact: () => null })).toThrow(/Invalid/);
    remove();
    expect(texts("ask @alpha about T-2")).toEqual(["T-2"]);
    expect(referenceFromHref("#lens-ref:demo.agent:%40alpha")).toBeNull();
    expect(referenceFromHref("#lens-ref:nobody:x")).toBeNull();
  });

  it("counts an upper bound of what any parse could link: escapes, character references, exact code spans", () => {
    expect(referenceCandidateCount("T\\-1 and &#84;-2 and &#x54;-3, `T-4` and `/home/earl/x.md`")).toBe(5);
    expect(referenceCandidateCount("T-1 ".repeat(5000))).toBe(REFERENCE_LINK_LIMIT + 1);
    expect(referenceCandidateCount("")).toBe(0);
  });

  it("reads a rendered link back as its reference", () => {
    expect(referenceFromHref("#lens-ref:ticket:T-24")).toEqual({ kind: "ticket", text: "T-24", value: "T-24", alias: "T-24" });
    expect(referenceFromHref("/home/earl/x/plan.md")?.kind).toBe("path");
    expect(referenceFromHref("https://example.com")).toBeNull();
    expect(referenceFromHref(undefined)).toBeNull();
  });
});
