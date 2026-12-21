// @vitest-environment jsdom
// References against the REAL rendered Markdown (Streamdown, as chats and
// channels render it). References are found in the parsed tree's prose text
// only: URLs, autolinks, existing links (inline and reference-style), code of
// every kind, images and raw HTML keep their source bytes. Large and streamed
// bodies render whole; links beyond the bound stay plain text.
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { ReferenceText } from "./ReferenceLink";
import { REFERENCE_LINK_LIMIT } from "./references";

afterEach(cleanup);

async function rendered(content: string, props: Partial<Parameters<typeof StreamdownMarkdown>[0]> = {}) {
  const view = render(<StreamdownMarkdown content={`${content}\n\nEND-MARK`} {...props} />);
  await screen.findByText(/END-MARK/);
  return view.container;
}

const hrefs = (root: Element) => [...root.querySelectorAll("a[href]")].map((a) => a.getAttribute("href"));
const ticketButtons = (root: Element) => [...root.querySelectorAll("button.lens-ref-link")].map((b) => b.textContent);

describe("ordinary mentions link", () => {
  it("in prose, lists, headings, quotes, emphasis, tables and before punctuation", async () => {
    const root = await rendered([
      "## T-80 status",
      "Picked up T-21 and T-22. Fixed in T-84.",
      "- T-81 in a list",
      "> T-82 done (see T-85)",
      "**T-83** is bold",
      "| a | b |\n|---|---|\n| T-86 | x |",
    ].join("\n\n"));
    expect(ticketButtons(root).sort()).toEqual(["T-21", "T-22", "T-80", "T-81", "T-82", "T-83", "T-84", "T-85", "T-86"]);
  });

  it("a code span that is exactly one ticket is its chip (no code box); a longer span links only its ticket", async () => {
    const root = await rendered("Also `T-22` and `T-23 plus`.");
    const button = screen.getByRole("button", { name: "T-22" });
    expect(button.querySelector("code")).toBeNull();
    expect(button.closest("code")).toBeNull();
    //: a ticket inside a longer code span links too, inside the code.
    const inside = screen.getByRole("button", { name: "T-23" });
    expect(inside.closest("code")?.textContent).toBe("T-23 plus");
    expect(ticketButtons(root)).toEqual(["T-22", "T-23"]);
  });

  it("a code span that is exactly a file path links, in documents and in chat (Operator: backticked paths open)", async () => {
    const doc = await rendered("Read `/home/operator/x/plan.md` first.", { referencePathsInCode: true });
    await waitFor(() => expect(doc.querySelector("a.lens-refchip--file")?.textContent).toBe("/home/operator/x/plan.md"));
    cleanup();
    const chat = await rendered("Read `/home/operator/x/plan.md` first.");
    await waitFor(() => expect(chat.querySelector("a.lens-refchip--file")?.textContent).toBe("/home/operator/x/plan.md"));
  });
});

describe.each([["streamed blocks", {}], ["settled (static)", { mode: "static" as const }]])("URLs, links and code keep their source bytes: %s", (_label, modeProps) => {
  it("renders both discussion addresses separated by an em dash", async () => {
    const pair = "T-7/TH-42—D-2/TH-43";
    const root = await rendered(`Compare ${pair} with [the original](https://example.test/${pair}).`, modeProps);
    await waitFor(() => expect([...root.querySelectorAll(".lens-ref-slot")].map(el => el.textContent))
      .toEqual(["T-7/TH-42", "D-2/TH-43"]));
    expect(root.textContent).toContain(pair);
    expect(root.querySelector('a')?.textContent).toBe("the original");
  });

  it("leaves a backticked relative filename containing adjacent discussion addresses intact", async () => {
    const filename = "T-7/TH-42—D-2/TH-43—summary.md";
    const root = await rendered(`Generated file: \`${filename}\`. See TH-42.`, modeProps);
    await waitFor(() => expect([...root.querySelectorAll(".lens-ref-slot")].map(el => el.textContent))
      .toEqual(["TH-42"]));
    expect(root.querySelector("code")?.textContent).toBe(filename);
  });

  it("recognises whole discussion addresses in prose and backticks while leaving authored links and fences alone", async () => {
    const root = await rendered([
      "See T-355/TH-194, `D-8/TH-21` and `revisit TH-33 tomorrow`.",
      "[T-2/TH-10](https://example.test/TH-40) and [`D-9/TH-50`][doc].",
      "[doc]: https://example.test/ref",
      "```\nT-3/TH-77\n```",
    ].join("\n\n"), modeProps);
    await waitFor(() => expect([...root.querySelectorAll(".lens-ref-slot")].map(el => el.textContent))
      .toEqual(["T-355/TH-194", "D-8/TH-21", "TH-33"]));
    expect(root.querySelector('a[href="https://example.test/TH-40"]')?.textContent).toBe("T-2/TH-10");
    expect(root.querySelector("pre")?.textContent).toContain("T-3/TH-77");
  });

  it("a bare URL or an angle-bracket autolink containing a ticket token is unchanged", async () => {
    const root = await rendered([
      "See https://example.org/issues/T-23 for details.",
      "Bare https://example.test/tasks/T-24",
      "Angle <https://example.test/tasks/T-25> and www.example.test/T-26 too.",
      "Schemeless example.test/tasks/T-27 and a mail ops@T-28.example.test.",
    ].join("\n\n"), modeProps);
    expect(hrefs(root)).toEqual(expect.arrayContaining([
      "https://example.org/issues/T-23",
      "https://example.test/tasks/T-24",
      "https://example.test/tasks/T-25",
    ]));
    for (const href of hrefs(root)) expect(href).not.toMatch(/%5B|lens-ref|\[/);
    expect(root.textContent).toContain("https://example.test/tasks/T-24");
    expect(root.textContent).toContain("example.test/tasks/T-27");
    expect(ticketButtons(root)).toEqual([]);
  });

  it("fenced, four-backtick, indented and blockquoted code shows its source, not generated Markdown", async () => {
    const root = await rendered([
      "```\nT-40 in a fence\n```",
      "````md\n```\nT-42 after a literal three-backtick line\n```\n````",
      "    T-31 in indented code",
      "> ```\n> T-30 in quoted code\n> ```",
      "> quoted prose, then\n>\n>     T-32 quoted indented code",
    ].join("\n\n"), modeProps);
    const code = [...root.querySelectorAll("pre, code")].map((node) => node.textContent ?? "").join("\n");
    for (const token of ["T-40 in a fence", "T-42 after a literal three-backtick line", "T-31 in indented code", "T-30 in quoted code", "T-32 quoted indented code"]) {
      expect(code).toContain(token);
    }
    expect(root.innerHTML).not.toContain("lens-ref");
    expect(root.textContent).not.toMatch(/\]\(#/);
    expect(ticketButtons(root)).toEqual([]);
  });

  it("images, raw HTML attributes and HTML anchors keep their bytes", async () => {
    const root = await rendered([
      "![T-50 alt](https://example.org/T-51.png)",
      'Raw <a href="https://example.org/T-52" title="T-53">T-54</a> and <code>T-55</code> here.',
    ].join("\n\n"), modeProps);
    expect(root.innerHTML).not.toContain("lens-ref");
    expect(ticketButtons(root)).toEqual([]);
  });

  it("a ticket token inside a file path is part of the path", async () => {
    const root = await rendered("Open /home/operator/T-23/notes.md now, and `/home/operator/T-24/x.md` too.", modeProps);
    expect(ticketButtons(root)).toEqual([]);
    expect(root.textContent).toContain("/home/operator/T-23/notes.md");
    expect(root.textContent).toContain("/home/operator/T-24/x.md");
  });
});

describe("existing links, inline and reference-style", () => {
  const linksSource = [
    "Inline [T-12](https://example.org/spec) and [see T-13 here](https://example.org/x).",
    "Reference [T-14][spec] and collapsed [T-15][].",
    "[spec]: https://example.org/spec-ref",
    "[T-15]: https://example.org/t15",
  ].join("\n\n");

  it("settled rows (one parse): destination and text are left entirely alone", async () => {
    const root = await rendered(linksSource, { mode: "static" });
    expect(hrefs(root)).toEqual([
      "https://example.org/spec",
      "https://example.org/x",
      "https://example.org/spec-ref",
      "https://example.org/t15",
    ]);
    expect([...root.querySelectorAll("a[href]")].map((a) => a.textContent)).toEqual(["T-12", "see T-13 here", "T-14", "T-15"]);
    expect(ticketButtons(root)).toEqual([]);
  });

  it("streamed blocks (the definition in another block): the reference-style source stays as written, not a ticket", async () => {
    const root = await rendered(linksSource);
    expect(hrefs(root)).toEqual(["https://example.org/spec", "https://example.org/x"]);
    expect(root.textContent).toContain("Reference [T-14][spec] and collapsed [T-15][].");
    expect(ticketButtons(root)).toEqual([]);
  });
});

describe("large and streaming bodies", () => {
  it("an allowed 524,288-character body renders whole; links stop at the bound and the rest is plain text", async () => {
    const body = "T-1 ".repeat(131072);
    expect(body.length).toBe(524288);
    const root = await rendered(body);
    expect(ticketButtons(root).length).toBeLessThanOrEqual(REFERENCE_LINK_LIMIT);
    expect((root.textContent ?? "").match(/T-1/g)?.length).toBe(131072);
  }, 60_000);

  it("plain text of the same size does the same", () => {
    const body = "T-1 ".repeat(131072);
    const { container } = render(<p><ReferenceText text={body} /></p>);
    expect(container.querySelectorAll("button.lens-ref-link").length).toBeLessThanOrEqual(REFERENCE_LINK_LIMIT);
    expect(container.textContent).toBe(body);
  });

  it("while streaming, an unclosed fence and a growing URL never link their ticket tokens", async () => {
    const full = "Working on it:\n\n```ts\n// T-70 in code\nconst x = 1;\n```\n\nSee https://example.test/tasks/T-71 next.";
    const view = render(<StreamdownMarkdown content={full.slice(0, 8)} mode="streaming" parseIncompleteMarkdown />);
    for (let end = 9; end <= full.length; end += 3) {
      view.rerender(<StreamdownMarkdown content={full.slice(0, end)} mode="streaming" parseIncompleteMarkdown />);
      expect(ticketButtons(view.container)).toEqual([]);
      for (const href of hrefs(view.container)) expect(href).not.toMatch(/lens-ref|%5B/);
    }
    view.rerender(<StreamdownMarkdown content={full} mode="streaming" parseIncompleteMarkdown />);
    await screen.findByText(/next\./);
    expect(ticketButtons(view.container)).toEqual([]);
  });

  it("plain text skips URL and path words but links the ticket beside them", () => {
    const { container } = render(<p><ReferenceText text="See https://example.org/issues/T-23, /home/operator/T-24/x.md, T-25." /></p>);
    expect([...container.querySelectorAll("button.lens-ref-link")].map((b) => b.textContent)).toEqual(["T-25"]);
    expect(container.textContent).toBe("See https://example.org/issues/T-23, /home/operator/T-24/x.md, T-25.");
  });
});
