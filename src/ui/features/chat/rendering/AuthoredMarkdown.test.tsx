// @vitest-environment jsdom
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AuthoredMarkdown } from "./AuthoredMarkdown";

afterEach(cleanup);

describe("standalone breaks before authored Markdown blocks", () => {
  it.each([
    { name: "setext heading", source: "Heading\n=======", selector: "h1", text: "Heading" },
    { name: "heading", source: "# Heading", selector: "h1", text: "Heading" },
    { name: "list", source: "- first item\n- second item", selector: "ul > li", text: "first item" },
    { name: "fence", source: "```txt\nraw\n```", selector: "pre code .lens-chat-code-linebody", text: "raw" },
    { name: "blockquote", source: "> quoted", selector: "blockquote", text: "quoted" },
    { name: "table without edge pipes", source: "Label | Value\n--- | ---\none | two", selector: "table td", text: "one" },
    { name: "table", source: "| Label | Value |\n| --- | --- |\n| one | two |", selector: "table td", text: "one" },
  ])("retains a break and the following $name", async ({ source, selector, text }) => {
    const { container } = render(<AuthoredMarkdown allowBreakTags content={`Before.\n\n<br>\n${source}`} />);
    await waitFor(() => {
      expect(container.querySelector("p")?.textContent).toBe("Before.");
      expect(container.querySelector(selector)?.textContent?.trim()).toBe(text);
    }, { timeout: 3000 });
    const following = container.querySelector(selector);
    expect(following?.textContent?.trim()).toBe(text);
    expect.soft([...container.querySelectorAll("p")].map(node => node.textContent)).not.toContain("\\");
    const breaks = container.querySelectorAll("br");
    expect(breaks).toHaveLength(1);
    expect(breaks[0].compareDocumentPosition(following!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("HTML and line breaks in saved discussion text", () => {
  it("uses a reference definition immediately following a standalone break", async () => {
    const source = "[Read this][report].\n\n<br>\n[report]: https://example.org/report";
    const { container } = render(<AuthoredMarkdown allowBreakTags content={source} />);
    await waitFor(() => expect(container.querySelector("p")).toBeTruthy(), { timeout: 3000 });
    const authored = [...container.querySelectorAll("a")].find(link => link.textContent === "Read this");
    expect.soft(authored?.getAttribute("href")).toBe("https://example.org/report");
    expect(container.querySelectorAll("br")).toHaveLength(1);
    expect(container.textContent).not.toContain("[report]:");
  });

  it("separates multiline definitions and keeps a break line inside a code span literal", async () => {
    const source = [
      "[First][one] and [Second][two].",
      "",
      "The code is `alpha",
      "<br>",
      "omega`.",
      "",
      "[one]:",
      "  https://example.org/one",
      '  "First title"',
      "<br>",
      "<BR />",
      "[two]: https://example.org/two",
      '  "Second title"',
    ].join("\n");
    const { container } = render(<AuthoredMarkdown allowBreakTags content={source} />);
    await waitFor(() => expect(container.querySelector("code")).toBeTruthy());
    expect(container.querySelector("code")?.textContent).toBe("alpha <br> omega");
    expect(container.querySelectorAll("br")).toHaveLength(2);
    for (const [name, id] of [["First", "one"], ["Second", "two"]]) {
      const link = [...container.querySelectorAll("a")].find(anchor => anchor.textContent === name);
      expect(link?.getAttribute("href")).toBe(`https://example.org/${id}`);
      expect(link?.getAttribute("title")).toBe(`${name} title`);
    }
  });

  it("renders a bare break while preserving code, escaped tags and other HTML literally", async () => {
    const source = [
      "Start<BR />End. Escape \\<br> and keep `<br/>` in code.",
      "",
      "    Indented <br> code",
      "",
      "<div>",
      "<br>",
      "<img src=\"https://example.org/proof.png\">",
      "</div>",
      "",
      "<br data-example=\"literal\">",
    ].join("\n");
    const { container } = render(<AuthoredMarkdown allowBreakTags content={source} />);
    await waitFor(() => expect(container.querySelector(".lens-chat-code-linebody")?.textContent).toBe("Indented <br> code"), { timeout: 3000 });
    expect(container.querySelectorAll("br")).toHaveLength(1);
    expect(container.querySelector("p code")?.textContent).toBe("<br/>");
    expect(container.textContent).toContain("Escape <br>");
    expect(container.textContent).toContain('<img src="https://example.org/proof.png">');
    expect(container.textContent).toContain('<br data-example="literal">');
    expect(container.querySelector("img[src]")).toBeNull();
  });

  it("preserves Windows prose line endings, hard breaks, blank paragraphs and explicit repeated breaks", async () => {
    const source = "First\r\nSecond  \r\nThird\\\r\nFourth\r\n\r\nFifth\r\n<br>\r\n<br>\r\nSixth";
    const { container } = render(<AuthoredMarkdown allowBreakTags content={source} />);
    await waitFor(() => expect(container.querySelectorAll("p")).toHaveLength(2), { timeout: 3000 });
    const paragraphs = container.querySelectorAll("p");
    expect(paragraphs[0].querySelectorAll("br")).toHaveLength(3);
    expect(paragraphs[0].textContent?.replace(/\s/g, "")).toBe("FirstSecondThirdFourth");
    expect(paragraphs[1].querySelectorAll("br")).toHaveLength(2);
    expect(paragraphs[1].textContent?.replace(/\s/g, "")).toBe("FifthSixth");
  });

  it("retains literal HTML and standard soft breaks in other authored Markdown", async () => {
    const { container } = render(<AuthoredMarkdown content={"First\nSecond<br>Third"} />);
    await waitFor(() => expect(container.querySelector("p")?.textContent).toContain("Second<br>Third"), { timeout: 3000 });
    expect(container.querySelector("br")).toBeNull();
  });
});
