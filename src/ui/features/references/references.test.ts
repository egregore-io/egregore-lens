import { describe, expect, it } from "vitest";
import {
  describeReference,
  codeSpanReferences,
  hrefForReference,
  openReference,
  REFERENCE_LINK_LIMIT,
  referenceFor,
  referenceFromHref,
  registerReferenceKind,
  shownDiscussion, scanReferences,
  type ReferenceKind,
} from "./references";

const texts = (text: string, limit?: number) => scanReferences(text, limit).map((span) => text.slice(span.start, span.end));

describe("references", () => {
  it("recognises a ticket or an absolute file path as a whole token", () => {
    expect(referenceFor("T-24")).toEqual({ kind: "ticket", text: "T-24", value: "T-24", alias: "T-24" });
    expect(referenceFor("/home/user/Projects/lens/src/app.ts:12")).toEqual({
      kind: "path", text: "/home/user/Projects/lens/src/app.ts:12", value: "/home/user/Projects/lens/src/app.ts", path: "/home/user/Projects/lens/src/app.ts", line: 12,
    });
    // A decision (`D-2`) is its own kind since Operator's story.
    expect(referenceFor("D-2")).toEqual({ kind: "decision", text: "D-2", value: "D-2", alias: "D-2" });
    for (const other of ["T-0", "TR-3", "TH-0", "D-0", "t-24", "src/app.ts", "/api/v1/users", "/home/a b.md", "T-24x"]) {
      expect(referenceFor(other)).toBeNull();
    }
  });

  it("finds tickets in prose, not in other kinds, word parts, URLs, paths, addresses or file names", () => {
    expect(texts("See T-24, (T-7) and T-11. Blocked by T-12: waiting.")).toEqual(["T-24", "T-7", "T-11", "T-12"]);
    expect(texts("TR-5 TH-06 AT-T-8 T-9a https://example.org/issues/T-23 example.test/T-1 /home/user/T-2/x.md ops@T-3.example T-4.md")).toEqual([]);
    expect(scanReferences("TR-5 D-7 xD-8 D-9.md").map((span) => span.ref.kind)).toEqual(["decision"]);
  });

  it("reads one message in a discussion as one reference, and nothing else after a colon", () => {
    for (const address of ["TH-12:003:001", "T-7/TH-12:001", "D-2/TH-12:fff"]) {
      expect(texts(`See ${address}, then (${address}).`)).toEqual([address, address]);
    }
    expect(texts("TH-12:30 TH-12:zzz TH-12:003x TH-12:000 TH-12:FFF")).toEqual(Array(5).fill("TH-12"));
    expect(texts("TH-12: see there")).toEqual(["TH-12"]);
    expect(codeSpanReferences("TH-12:003:001").map(link => link.ref?.value)).toEqual(["TH-12:003:001"]);
    expect(shownDiscussion("T-7/TH-12:003:001")).toBe("T-7/TH-12");
  });

  it("recognises a discussion as one reference in prose and inline code, including at the link limit", () => {
    for (const address of ["T-355/TH-194", "D-8/TH-210", "TH-194"]) {
      const ref = { kind: "discussion", text: address, value: address };
      expect(referenceFor(address)).toEqual(ref);
      expect(referenceFromHref(hrefForReference(ref))).toEqual(ref);
      const prose = `See (${address}), then T-274.`;
      expect(scanReferences(prose, 1).map(span => span.ref)).toEqual([ref]);
      expect(texts(prose)).toEqual([address, "T-274"]);
      expect(codeSpanReferences(prose).map(link => link.ref?.value)).toEqual([address, "T-274"]);
      expect(codeSpanReferences(address).map(link => link.ref)).toEqual([ref]);
    }
  });

  it("keeps malformed discussions, entry aliases, paths, URLs and file names whole", () => {
    for (const value of [
      "T-0/TH-1", "T-2/TH-00", "T-2/TH-", "TH-012", "TH-12345678901234567",
      "D-12345678901234567/TH-4", "T-2/TH-3#1", "TH-3#1", "TH-4-old", "T-2/TH-4suffix",
      "https://host/T-2/TH-4", "relative/T-2/TH-4", "/home/user/T-2/TH-4",
      "T-2/TH-4.md", "T-2/TH-4/more", "ops@TH-4.example", "badT-2/TH-4", "file.TH-4",
    ]) {
      expect(scanReferences(value), value).toEqual([]);
      expect(codeSpanReferences(value).filter(link => link.ref?.kind === "discussion"), value).toEqual([]);
    }
  });

  it("keeps the two discussion addresses separated by an em dash distinct", () => {
    const pair = "T-7/TH-42—D-2/TH-43";
    expect(texts("T-7/TH-42:001—D-2/TH-43:00a:0ff")).toEqual(["T-7/TH-42:001", "D-2/TH-43:00a:0ff"]);
    expect(texts(pair)).toEqual(["T-7/TH-42", "D-2/TH-43"]);
    expect(texts(pair, 1)).toEqual(["T-7/TH-42"]);
    expect(codeSpanReferences(pair).map(link => link.ref?.value)).toEqual(["T-7/TH-42", "D-2/TH-43"]);
    expect(texts(`TH-1,${pair};TH-2.`)).toEqual(["TH-1", "T-7/TH-42", "D-2/TH-43", "TH-2"]);
    for (const path of [`https://example.test/${pair}`, `docs/${pair}`, `${pair}/draft.md`, `${pair}.md`]) {
      expect(texts(path), path).toEqual([]);
    }
  });

  it("keeps a relative filename containing adjacent discussion addresses opaque", () => {
    for (const filename of [
      "T-7/TH-42—D-2/TH-43—summary.md",
      "T-7/TH-42—D-2/TH-43—TH-42.md",
      "T-7/TH-42—appendix.tar.gz",
    ]) {
      expect(texts(filename), filename).toEqual([]);
      expect(codeSpanReferences(filename), filename).toEqual([]);
    }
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

  it("reads a rendered link back as its reference", () => {
    expect(referenceFromHref("#lens-ref:ticket:T-24")).toEqual({ kind: "ticket", text: "T-24", value: "T-24", alias: "T-24" });
    expect(referenceFromHref("/home/user/x/plan.md")?.kind).toBe("path");
    expect(referenceFromHref("https://example.com")).toBeNull();
    expect(referenceFromHref(undefined)).toBeNull();
  });

  it("handles trailing punctuation, bracket/quote wrappers, and balanced internal brackets for ~/ paths", () => {
    for (const punct of [":", ",", ".", ";", "!", "?", "):", ").", "”", "’", '"', "'"]) {
      expect(texts(`See ~/notes/plan.md${punct}`)).toEqual(["~/notes/plan.md"]);
    }
    expect(texts("(~/notes/plan.md): [~/x[1].md]: {~/a.md} <~/b.md>")).toEqual([
      "~/notes/plan.md",
      "~/x[1].md",
      "~/a.md",
      "~/b.md",
    ]);
    expect(texts(`"~/a.md" '~/b.md' “~/c.md” ‘~/d.md’ ~/report(1).pdf! ~/dir(1))`)).toEqual([
      "~/a.md",
      "~/b.md",
      "~/c.md",
      "~/d.md",
      "~/report(1).pdf",
      "~/dir(1)",
    ]);
    expect(referenceFor("~/notes/x.md!")).toEqual({
      kind: "path",
      text: "~/notes/x.md!",
      value: "~/notes/x.md",
      path: "~/notes/x.md",
    });
    expect(referenceFor("~/report(1).pdf:12")).toEqual({
      kind: "path",
      text: "~/report(1).pdf:12",
      value: "~/report(1).pdf",
      path: "~/report(1).pdf",
      line: 12,
    });
  });
});
