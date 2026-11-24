import { describe, expect, it } from "vitest";
import {
  describeReference,
  linkifyReferences,
  openReference,
  referenceFor,
  referenceFromHref,
  registerReferenceKind,
} from "./references";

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

  it("links tickets in prose and code spans that are exactly one reference", () => {
    const md = "See T-24 and `T-7`, also `/home/earl/x/plan.md` and `/home/earl/x/a.md b`.";
    expect(linkifyReferences(md)).toBe(
      "See [T-24](#lens-ref:ticket:T-24) and [`T-7`](#lens-ref:ticket:T-7), also [`/home/earl/x/plan.md`](/home/earl/x/plan.md) and `/home/earl/x/a.md b`.",
    );
  });

  it("leaves fenced code, existing links, autolinks, other kinds and word parts alone", () => {
    const md = [
      "[T-3](https://example.com) <https://example.com/T-4> TR-5 TH-6 D-7 AT-T-8 T-9a",
      "```",
      "T-10 in code",
      "```",
      "T-11.",
    ].join("\n");
    expect(linkifyReferences(md)).toBe([
      "[T-3](https://example.com) <https://example.com/T-4> TR-5 TH-6 D-7 AT-T-8 T-9a",
      "```",
      "T-10 in code",
      "```",
      "[T-11](#lens-ref:ticket:T-11).",
    ].join("\n"));
  });

  it("a registered kind links, reads back and opens through the one registry; removed, it is plain text again", () => {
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
    expect(linkifyReferences("ask @alpha about T-2")).toBe(
      "ask [@alpha](#lens-ref:demo.agent:%40alpha) about [T-2](#lens-ref:ticket:T-2)",
    );
    const ref = referenceFromHref("#lens-ref:demo.agent:%40alpha")!;
    expect(ref).toEqual({ kind: "demo.agent", text: "@alpha", value: "alpha" });
    expect(openReference(ref, {})).toBe(true);
    expect(opened).toEqual(["alpha"]);
    expect(describeReference(ref)).toBe("alpha, online");
    // One owner per kind; ids are checked.
    expect(() => registerReferenceKind({ id: "demo.agent", exact: () => null })).toThrow(/already registered/);
    expect(() => registerReferenceKind({ id: "bad id!", exact: () => null })).toThrow(/Invalid/);
    remove();
    expect(linkifyReferences("ask @alpha about T-2")).toBe("ask @alpha about [T-2](#lens-ref:ticket:T-2)");
    expect(referenceFromHref("#lens-ref:demo.agent:%40alpha")).toBeNull();
    expect(referenceFromHref("#lens-ref:nobody:x")).toBeNull();
  });

  it("linkifies a 4,000-message chat quickly, and a re-render of the same text costs a lookup", () => {
    const messages = Array.from({ length: 4000 }, (_, index) => [
      `Row ${index}: picked up T-${(index % 90) + 1}, see /home/earl/Projects/lens/src/file${index}.ts:${index + 1}.`,
      index % 7 === 0 ? "```ts\nconst T = 1; // T-5 stays code\n```" : "Plain prose with `code` and a [link](https://example.com).",
      "A longer paragraph ".repeat(index % 5 === 0 ? 40 : 4),
    ].join("\n"));
    const started = performance.now();
    for (const message of messages) linkifyReferences(message);
    const first = performance.now() - started;
    const again = performance.now();
    for (const message of messages) linkifyReferences(message);
    const second = performance.now() - again;
    // Generous bounds for a loaded CI machine; the measured values are reported by the lane.
    expect(first).toBeLessThan(1500);
    expect(second).toBeLessThan(first);
    console.info(`[references] 4000 messages: first ${first.toFixed(1)} ms, cached ${second.toFixed(1)} ms`);
  });

  it("reads a rendered link back as its reference", () => {
    expect(referenceFromHref("#lens-ref:ticket:T-24")).toEqual({ kind: "ticket", text: "T-24", value: "T-24", alias: "T-24" });
    expect(referenceFromHref("/home/earl/x/plan.md")?.kind).toBe("path");
    expect(referenceFromHref("https://example.com")).toBeNull();
    expect(referenceFromHref(undefined)).toBeNull();
  });
});
