import { describe, expect, it } from "vitest";
import {
  linkifyReferences,
  referenceFor,
  referenceFromHref,
} from "./references";

describe("references", () => {
  it("recognises a ticket or an absolute file path as a whole token", () => {
    expect(referenceFor("T-24")).toEqual({ kind: "ticket", text: "T-24", alias: "T-24" });
    expect(referenceFor("/home/owner/Projects/lens/src/app.ts:12")).toEqual({
      kind: "path", text: "/home/owner/Projects/lens/src/app.ts:12", path: "/home/owner/Projects/lens/src/app.ts", line: 12,
    });
    for (const other of ["T-0", "TR-3", "TH-1", "D-2", "t-24", "src/app.ts", "/api/v1/users", "/home/a b.md", "T-24x"]) {
      expect(referenceFor(other)).toBeNull();
    }
  });

  it("links tickets in prose and code spans that are exactly one reference", () => {
    const md = "See T-24 and `T-7`, also `/home/owner/x/plan.md` and `/home/owner/x/a.md b`.";
    expect(linkifyReferences(md)).toBe(
      "See [T-24](#lens-ref:ticket:T-24) and [`T-7`](#lens-ref:ticket:T-7), also [`/home/owner/x/plan.md`](/home/owner/x/plan.md) and `/home/owner/x/a.md b`.",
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

  it("reads a rendered link back as its reference", () => {
    expect(referenceFromHref("#lens-ref:ticket:T-24")).toEqual({ kind: "ticket", text: "T-24", alias: "T-24" });
    expect(referenceFromHref("/home/owner/x/plan.md")?.kind).toBe("path");
    expect(referenceFromHref("https://example.com")).toBeNull();
    expect(referenceFromHref(undefined)).toBeNull();
  });
});
