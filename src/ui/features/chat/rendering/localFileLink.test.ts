import { describe, expect, it } from "vitest";
import { linkifyBareLocalFilePaths, localizeMarkdownFileUrls } from "./localFileLink";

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
