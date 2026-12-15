// @vitest-environment jsdom
import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { bindFilters, blockContent, withHtmlBlocks } from "./ReaderHtml";

const example = "```html-lens\n<strong>Hello</strong>\n```";

it("isolates closed top-level blocks and keeps surrounding Markdown", () => {
  const render = (source: string) => renderToStaticMarkup(<>{withHtmlBlocks(source, text => text)}</>);
  const html = render("Start\n\n" + example + "\n\nEnd");
  expect(html).toContain('sandbox="allow-same-origin"');
  expect(html).toMatch(/Start[\s\S]*<iframe[\s\S]*End/);
  for (const text of [example.slice(0, -3), example.replace("html-lens", "html"), "````md\n" + example + "\n````"]) {
    expect(render(text)).not.toContain("<iframe");
  }
});

it("preserves inline styles and vector shapes while limiting the block to display elements", () => {
  const content = blockContent('<style>p{margin:0}</style><svg><path d="M0 0"/></svg><script>void 0</script><a href="/">Title</a><form><input></form>');
  expect(content.querySelector("style")).toBeTruthy();
  expect(content.querySelector("svg path")).toBeTruthy();
  expect(content.querySelector("script,a,form,input")).toBeNull();
});

it("combines tag and text filters including aliases and blank results", () => {
  const body = document.createElement("div");
  body.append(blockContent('<input data-lens-search><select data-lens-filter><option>Home</option></select><output data-lens-count></output><p data-lens-empty>None</p><details data-lens-item="alias" data-lens-tags="Jobs|Home">Ticket</details><details data-lens-item data-lens-tags="Jobs">Clock</details>'));
  const dispose = bindFilters(body);
  const field = body.querySelector("input")!;
  for (const [q, count] of [["ALIAS","1"],["tick","1"],["clock","0"],["","1"]]) {
    field.value = q;
    field.dispatchEvent(new Event("input"));
    expect(body.querySelector("output")?.value).toBe(count);
    expect(body.querySelector("p")?.hidden).toBe(count !== "0");
  }
  dispose();
});
