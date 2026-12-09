import { describe, expect, it } from "vitest";
import {
  exactLocalFileCandidates,
  linkifyBareLocalFilePaths,
  localizeMarkdownFileUrls,
  parseLocalFileLink,
  resolveDocumentRelativeHref,
} from "./localFileLink";

describe("localFileLink opaque HTML self-closing and comment handling", () => {
  it("keeps bare paths linkifiable after self-closing foreign SVG and MathML tags", () => {
    expect(linkifyBareLocalFilePaths('<svg width="16" /> /tmp/after-svg.md')).toBe(
      '<svg width="16" /> [/tmp/after-svg.md](/tmp/after-svg.md)',
    );
    expect(linkifyBareLocalFilePaths('<svg width="16"/> /tmp/after-svg.md')).toBe(
      '<svg width="16"/> [/tmp/after-svg.md](/tmp/after-svg.md)',
    );
    expect(linkifyBareLocalFilePaths("<svg/> /tmp/after-svg.md")).toBe(
      "<svg/> [/tmp/after-svg.md](/tmp/after-svg.md)",
    );
    expect(linkifyBareLocalFilePaths("<svg /> /tmp/after-svg.md")).toBe(
      "<svg /> [/tmp/after-svg.md](/tmp/after-svg.md)",
    );
    expect(linkifyBareLocalFilePaths('<SVG width="16" /> (note, /home/developer/Downloads/temp/x.md):')).toBe(
      '<SVG width="16" /> (note, [/home/developer/Downloads/temp/x.md](/home/developer/Downloads/temp/x.md)):',
    );
    expect(linkifyBareLocalFilePaths("<math /> /tmp/after-math.md")).toBe(
      "<math /> [/tmp/after-math.md](/tmp/after-math.md)",
    );
    expect(linkifyBareLocalFilePaths('<math display="block"/> /tmp/after-math.md')).toBe(
      '<math display="block"/> [/tmp/after-math.md](/tmp/after-math.md)',
    );
    expect(linkifyBareLocalFilePaths("<svg width=16 /> /tmp/after-svg.md")).toBe(
      "<svg width=16 /> [/tmp/after-svg.md](/tmp/after-svg.md)",
    );
    expect(linkifyBareLocalFilePaths('<svg width="16"height="16" /> /tmp/after-svg.md')).toBe(
      '<svg width="16"height="16" /> [/tmp/after-svg.md](/tmp/after-svg.md)',
    );
    expect(linkifyBareLocalFilePaths('<svg width="16"height="16"/> /tmp/after-svg.md')).toBe(
      '<svg width="16"height="16"/> [/tmp/after-svg.md](/tmp/after-svg.md)',
    );
    expect(linkifyBareLocalFilePaths("<svg disabled/> /tmp/after-svg.md")).toBe(
      "<svg disabled/> [/tmp/after-svg.md](/tmp/after-svg.md)",
    );
    expect(linkifyBareLocalFilePaths('<a href="/tmp/linked-a.md"title="x">/tmp/in-a.md</a> /tmp/after-a.md')).toBe(
      '<a href="/tmp/linked-a.md"title="x">/tmp/in-a.md</a> [/tmp/after-a.md](/tmp/after-a.md)',
    );
  });

  it("does not treat quoted, unquoted-value, or space-before-> /> inside foreign tags as self-closing", () => {
    expect(linkifyBareLocalFilePaths('<svg data-x="/>">/tmp/inside-svg.md</svg> /tmp/after-svg.md')).toBe(
      '<svg data-x="/>">/tmp/inside-svg.md</svg> [/tmp/after-svg.md](/tmp/after-svg.md)',
    );
    expect(linkifyBareLocalFilePaths("<svg data-x='/>'>/tmp/inside-svg.md</svg> /tmp/after-svg.md")).toBe(
      "<svg data-x='/>'>/tmp/inside-svg.md</svg> [/tmp/after-svg.md](/tmp/after-svg.md)",
    );
    expect(linkifyBareLocalFilePaths("<svg width=16/> /tmp/inside-svg.md</svg> /tmp/after-svg.md")).toBe(
      "<svg width=16/> /tmp/inside-svg.md</svg> [/tmp/after-svg.md](/tmp/after-svg.md)",
    );
    expect(linkifyBareLocalFilePaths('<svg width="16" / > /tmp/inside-svg.md</svg> /tmp/after-svg.md')).toBe(
      '<svg width="16" / > /tmp/inside-svg.md</svg> [/tmp/after-svg.md](/tmp/after-svg.md)',
    );
  });

  it("preserves nesting across nested foreign and self-closing tags", () => {
    expect(linkifyBareLocalFilePaths("<svg><svg />/tmp/still-inside.md</svg> /tmp/outside.md")).toBe(
      "<svg><svg />/tmp/still-inside.md</svg> [/tmp/outside.md](/tmp/outside.md)",
    );
    expect(
      localizeMarkdownFileUrls("<svg><svg />[in](file:///tmp/in.md)</svg> [out](file:///tmp/out.md)"),
    ).toBe("<svg><svg />[in](file:///tmp/in.md)</svg> [out](/tmp/out.md)");
  });

  it("keeps non-foreign HTML tags with /> opaque until their closing tag (HTML5 semantics)", () => {
    expect(linkifyBareLocalFilePaths("<pre /> /tmp/in-pre.md </pre> /tmp/after-pre.md")).toBe(
      "<pre /> /tmp/in-pre.md </pre> [/tmp/after-pre.md](/tmp/after-pre.md)",
    );
    expect(linkifyBareLocalFilePaths('<a href="/x" /> /tmp/in-a.md </a> /tmp/after-a.md')).toBe(
      '<a href="/x" /> /tmp/in-a.md </a> [/tmp/after-a.md](/tmp/after-a.md)',
    );
  });

  it("ignores opaque tags inside HTML comments while respecting rawtext script/style/textarea boundaries", () => {
    expect(linkifyBareLocalFilePaths("<!-- <svg> --> /tmp/after-comment.md")).toBe(
      "<!-- <svg> --> [/tmp/after-comment.md](/tmp/after-comment.md)",
    );
    expect(linkifyBareLocalFilePaths("<!-- <pre> --> /tmp/after-comment.md")).toBe(
      "<!-- <pre> --> [/tmp/after-comment.md](/tmp/after-comment.md)",
    );
    expect(linkifyBareLocalFilePaths("<pre> <!-- </pre> --> /tmp/in-pre.md </pre> /tmp/after-pre.md")).toBe(
      "<pre> <!-- </pre> --> /tmp/in-pre.md </pre> [/tmp/after-pre.md](/tmp/after-pre.md)",
    );
    expect(linkifyBareLocalFilePaths("<script><!-- </script> --></script> /tmp/after-script.md")).toBe(
      "<script><!-- </script> --></script> [/tmp/after-script.md](/tmp/after-script.md)",
    );
  });
});

describe("document relative href resolution and #heading anchor parsing", () => {
  const DOC_PATH = "/repo/docs/project-workflow/index.md";

  it("strips #heading from local file links and preserves anchor metadata while keeping #L line ranges intact", () => {
    expect(parseLocalFileLink({ href: "/abs/path.md#heading" })).toEqual({
      anchor: "heading",
      column: undefined,
      line: undefined,
      path: "/abs/path.md",
      raw: "/abs/path.md#heading",
    });

    expect(parseLocalFileLink({ href: "file:///abs/path.md#heading" })).toEqual({
      anchor: "heading",
      column: undefined,
      line: undefined,
      path: "/abs/path.md",
      raw: "file:///abs/path.md#heading",
    });

    expect(
      parseLocalFileLink({ href: "./rel.md#heading", documentPath: DOC_PATH }),
    ).toEqual({
      anchor: "heading",
      column: undefined,
      line: undefined,
      path: "/repo/docs/project-workflow/rel.md",
      raw: "./rel.md#heading",
    });

    expect(
      parseLocalFileLink({ href: "../other.md#status", documentPath: DOC_PATH }),
    ).toEqual({
      anchor: "status",
      column: undefined,
      line: undefined,
      path: "/repo/docs/other.md",
      raw: "../other.md#status",
    });

    expect(parseLocalFileLink({ href: "/abs/path.md#L10" })).toEqual({
      column: undefined,
      line: 10,
      path: "/abs/path.md",
      raw: "/abs/path.md#L10",
    });

    expect(parseLocalFileLink({ href: "file:///abs/path.md#L10-L20" })).toEqual({
      column: undefined,
      line: 10,
      path: "/abs/path.md",
      raw: "file:///abs/path.md#L10-L20",
    });

    expect(exactLocalFileCandidates("file:///abs/path.md#heading", "/abs/path.md", ")")).toEqual([]);
    expect(exactLocalFileCandidates("/abs/path.md#heading", "/abs/path.md", ")")).toEqual([]);
  });

  it("preserves #heading when localizing file:/// URLs in Markdown", () => {
    expect(
      localizeMarkdownFileUrls("[Ticket](file:///repo/docs/project-workflow/tickets.md#status)"),
    ).toBe("[Ticket](/repo/docs/project-workflow/tickets.md#status)");
    expect(
      localizeMarkdownFileUrls("[Line](file:///repo/docs/project-workflow/tickets.md#L10-L20)"),
    ).toBe("[Line](/repo/docs/project-workflow/tickets.md:10)");
  });

  it("resolves relative paths against dirname(documentPath) and rejects dangerous schemes", () => {
    expect(resolveDocumentRelativeHref("./tickets.md", DOC_PATH)).toBe(
      "/repo/docs/project-workflow/tickets.md",
    );
    expect(resolveDocumentRelativeHref("../other.md", DOC_PATH)).toBe("/repo/docs/other.md");
    expect(resolveDocumentRelativeHref("sub/note.md", DOC_PATH)).toBe(
      "/repo/docs/project-workflow/sub/note.md",
    );
    expect(resolveDocumentRelativeHref("./tickets.md#status", DOC_PATH)).toBe(
      "/repo/docs/project-workflow/tickets.md#status",
    );
    expect(resolveDocumentRelativeHref("./tickets.md#L10-L20", DOC_PATH)).toBe(
      "/repo/docs/project-workflow/tickets.md#L10-L20",
    );
    expect(resolveDocumentRelativeHref("../dir/a%20b.md", DOC_PATH)).toBe("/repo/docs/dir/a%20b.md");
    expect(resolveDocumentRelativeHref("tickets.md:42", DOC_PATH)).toBe(
      "/repo/docs/project-workflow/tickets.md:42",
    );

    expect(resolveDocumentRelativeHref("#contents", DOC_PATH)).toBeNull();
    expect(resolveDocumentRelativeHref("/repo/abs.md", DOC_PATH)).toBeNull();
    expect(resolveDocumentRelativeHref("~/notes.md", DOC_PATH)).toBeNull();
    expect(resolveDocumentRelativeHref("https://example.com", DOC_PATH)).toBeNull();
    expect(resolveDocumentRelativeHref("javascript:alert(1)", DOC_PATH)).toBeNull();
    expect(resolveDocumentRelativeHref("javascript:123", DOC_PATH)).toBeNull();
    expect(resolveDocumentRelativeHref("data:text/html,hi", DOC_PATH)).toBeNull();
    expect(resolveDocumentRelativeHref("vbscript:msgbox(1)", DOC_PATH)).toBeNull();

    expect(parseLocalFileLink({ href: "javascript:alert(1)", documentPath: DOC_PATH })).toBeNull();
    expect(parseLocalFileLink({ href: "data:text/html,hi", documentPath: DOC_PATH })).toBeNull();
  });
});
