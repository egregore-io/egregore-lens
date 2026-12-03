// @vitest-environment jsdom
// T-968: a local file path inside bold, em, a list item or a table cell is a
// file chip with its exact spelled path, as in a plain paragraph. Controls
// (Bravo's holds on bce2946f and c5a8592e): a closing `**`, `*`, `__`, `_`, `~~`
// or `|` is dropped only where the parsed tree shows it is a delimiter;
// otherwise the exact spelled name links, or the text stays text (never a
// shortened filename), and a written token the parser cut at a formatting
// boundary is never linked by a part of it. Raw HTML regions stay opaque by
// the same HTML5 rules in both passes, across formatting parents (no chip, no
// probe); the new links count in the row's budget.
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { resetReferenceDataForTests } from "@/ui/features/references/chips/referenceData";
import { ReferenceBudget } from "@/ui/features/references/ReferenceBudget";
import StreamdownMarkdown from "./StreamdownMarkdown";

vi.mock("@/stores/workbench/explorer", () => ({ requestExplorerFileOpen: vi.fn() }));
vi.mock("@/ui/workbench/routing", () => ({ requestPaneActivation: vi.fn() }));

afterEach(() => {
  resetReferenceDataForTests();
  cleanup();
  vi.clearAllMocks();
});

const PATH = "/home/developer/Projects/app/src/App.tsx";

function fileChips(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(".lens-refchip--file"));
}

async function expectChips(container: HTMLElement, paths: string[]) {
  await waitFor(() => expect(fileChips(container).map((chip) => chip.textContent)).toEqual(paths));
  return fileChips(container);
}

/** No link anywhere carries a closing emphasis run or a table bar. */
function expectNoFormattingInLinks(container: HTMLElement) {
  for (const link of container.querySelectorAll("a, .lens-refchip")) {
    expect(link.textContent ?? "").not.toMatch(/[*|~]|__/);
    expect(link.getAttribute("href") ?? "").not.toMatch(/[*|~]|__/);
  }
}

function probeRuntime() {
  const readFile = vi.fn(async (path: string) => {
    throw new Error(`No file at ${path}`);
  });
  installLensRuntime(createTestRuntime({ workspace: { readFile } } as never));
  return readFile;
}

describe("file paths inside emphasis, lists and tables", () => {
  it.each([
    ["bold **", `See **${PATH}** now`, "strong"],
    ["bold __", `See __${PATH}__ now`, "strong"],
    ["em *", `See *${PATH}* now`, "em"],
    ["em _", `See _${PATH}_ now`, "em"],
  ])("a path in %s is a file chip with the exact path, still inside its emphasis", async (_label, content, tag) => {
    const view = render(<StreamdownMarkdown content={content} />);
    const [chip] = await expectChips(view.container, [PATH]);
    expect(screen.getByRole("link", { name: PATH })).toBe(chip);
    expect(chip!.closest(tag)).not.toBeNull();
    expect(view.container.textContent).toBe(`See ${PATH} now`);
    expectNoFormattingInLinks(view.container);
  });

  it("a path in bold with trailing punctuation keeps the punctuation outside the chip", async () => {
    const view = render(<StreamdownMarkdown content={`Edited **${PATH}**.`} />);
    await expectChips(view.container, [PATH]);
    expect(view.container.textContent).toBe(`Edited ${PATH}.`);
  });

  it("a bold path followed by punctuation inside the bold strips it from the chip", async () => {
    const view = render(<StreamdownMarkdown content={`Edited **${PATH}:**`} />);
    await expectChips(view.container, [PATH]);
    expect(view.container.textContent).toBe(`Edited ${PATH}:`);
  });

  it("a path ending a bold span after a space keeps the exact filename and the bold (the raw pass never eats **)", async () => {
    const view = render(<StreamdownMarkdown content={"**See /repo/notes.md** and **Read /repo/plan.md:** then"} />);
    const chips = await expectChips(view.container, ["/repo/notes.md", "/repo/plan.md"]);
    expect(chips[0]!.closest("strong")?.textContent).toBe("See /repo/notes.md");
    expect(chips[1]!.closest("strong")?.textContent).toBe("Read /repo/plan.md:");
    expect(view.container.textContent).toBe("See /repo/notes.md and Read /repo/plan.md: then");
    expectNoFormattingInLinks(view.container);
  });

  it("a path in a list item is a file chip with the exact path", async () => {
    const view = render(<StreamdownMarkdown content={`Files:\n\n- ${PATH}\n- **${PATH.replace("App", "Main")}**\n`} />);
    const chips = await expectChips(view.container, [PATH, PATH.replace("App", "Main")]);
    for (const chip of chips) expect(chip.closest("li")).not.toBeNull();
  });

  it("a path in a table cell is a file chip with the exact path", async () => {
    const content = `| File | Note |\n| --- | --- |\n| ${PATH} | changed |\n|${PATH.replace("App", "Main")}| **${PATH.replace("App", "Side")}** |\n`;
    const view = render(<StreamdownMarkdown content={content} />);
    const chips = await expectChips(view.container, [PATH, PATH.replace("App", "Main"), PATH.replace("App", "Side")]);
    for (const chip of chips) expect(chip.closest("td")).not.toBeNull();
  });

  it("a compact cell with a space before the path and none before its bar keeps the table and the exact path", async () => {
    const view = render(<StreamdownMarkdown content={"| File | Note |\n| --- | --- |\n| /repo/a.md| ok |\n| x |/repo/b.md|\n"} />);
    const chips = await expectChips(view.container, ["/repo/a.md", "/repo/b.md"]);
    const rows = view.container.querySelectorAll("tbody tr");
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row.querySelectorAll("td")).toHaveLength(2);
    expect(chips[0]!.closest("td")?.textContent).toBe("/repo/a.md");
    expect(rows[0]!.querySelectorAll("td")[1]!.textContent).toBe("ok");
    expect(chips[1]!.closest("td")?.textContent).toBe("/repo/b.md");
    expectNoFormattingInLinks(view.container);
  });

  it("a literal * or | in prose never links a shortened name: the text stays text", async () => {
    const view = render(<StreamdownMarkdown content={"Stars ** and bars | and /repo/** and /repo/| and /repo/a|b.md stay text"} />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(fileChips(view.container)).toHaveLength(0);
    expect(view.container.querySelector("a")).toBeNull();
    expect(view.container.textContent).toBe("Stars ** and bars | and /repo/** and /repo/| and /repo/a|b.md stay text");
  });

  it("a filename that ends in _ or ~ links by its exact name, never a shorter one", async () => {
    const view = render(<StreamdownMarkdown content={"Plain /repo/draft_ and /repo/draft~ then **/repo/notes_** and *see /repo/old~*"} />);
    const chips = await expectChips(view.container, ["/repo/draft_", "/repo/draft~", "/repo/notes_", "/repo/old~"]);
    expect(chips[2]!.closest("strong")).not.toBeNull();
    expect(chips[3]!.closest("em")).not.toBeNull();
    expect(view.container.textContent).toBe("Plain /repo/draft_ and /repo/draft~ then /repo/notes_ and see /repo/old~");
  });

  it("parsed __, _ and ~~ delimiters close around the exact path", async () => {
    const view = render(<StreamdownMarkdown content={"__See /repo/x.md__ and ~~old /repo/old.md~~ and _/repo/y.md_"} />);
    const chips = await expectChips(view.container, ["/repo/x.md", "/repo/old.md", "/repo/y.md"]);
    expect(chips[0]!.closest("strong")?.textContent).toBe("See /repo/x.md");
    expect(chips[1]!.closest("del")?.textContent).toBe("old /repo/old.md");
    expect(chips[2]!.closest("em")?.textContent).toBe("/repo/y.md");
    expectNoFormattingInLinks(view.container);
  });

  it("a path with underscores inside em keeps its underscores", async () => {
    const path = "/home/developer/Projects/app/src/my_file_name.ts";
    const view = render(<StreamdownMarkdown content={`See *${path}* now`} />);
    await expectChips(view.container, [path]);
  });

  it("a path inside inline code keeps its current behaviour, in bold or not", async () => {
    const plain = render(<StreamdownMarkdown content={`Keep \`${PATH}\` literal`} />);
    await act(async () => {});
    const expected = plain.container.querySelector("p")!.innerHTML.replace(/^Keep | literal$/g, "");
    cleanup();
    const view = render(<StreamdownMarkdown content={`Keep **\`${PATH}\`** literal`} />);
    await act(async () => {});
    expect(view.container.querySelector("strong")!.innerHTML).toBe(expected);
  });
});

describe("controls: a path cut by the parser is never linked by a part of it", () => {
  it.each([
    ["a strong run inside the token", "See /home/developer/a**b**.md now", "See /home/developer/ab.md now"],
    ["stars glued to a word before the path (literal, not bold)", "See x**/home/developer/a.md** now", "See x**/home/developer/a.md** now"],
    ["a strong path glued to more name after it", "See **/home/developer/a.md**.bak now", "See /home/developer/a.md.bak now"],
  ])("%s: no chip, the written text stays", async (_label, content, text) => {
    const readFile = probeRuntime();
    const view = render(<StreamdownMarkdown content={content} />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(fileChips(view.container)).toHaveLength(0);
    expect(view.container.querySelector("a")).toBeNull();
    expect(view.container.textContent).toBe(text);
    expect(readFile).not.toHaveBeenCalled();
  });

  it("an em run inside the token: no chip and no probe", async () => {
    const readFile = probeRuntime();
    const view = render(<StreamdownMarkdown content={"See /home/developer/a*b*.md now"} />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(view.container.querySelector("em")?.textContent).toBe("b");
    expect(fileChips(view.container)).toHaveLength(0);
    expect(view.container.querySelector("a")).toBeNull();
    expect(readFile).not.toHaveBeenCalled();
  });

  it("intraword underscores are not emphasis: the exact name with them links", async () => {
    const view = render(<StreamdownMarkdown content={"See /home/developer/a_b_.md now"} />);
    await expectChips(view.container, ["/home/developer/a_b_.md"]);
    expect(view.container.querySelector("em")).toBeNull();
  });

  it("the standalone emphasized path still links, with sentence punctuation after its closing delimiter", async () => {
    const view = render(<StreamdownMarkdown content={"See **/home/developer/a.md**. Then (*/home/developer/b.md*), done"} />);
    const chips = await expectChips(view.container, ["/home/developer/a.md", "/home/developer/b.md"]);
    expect(chips[0]!.closest("strong")).not.toBeNull();
    expect(chips[1]!.closest("em")).not.toBeNull();
    expect(view.container.textContent).toBe("See /home/developer/a.md. Then (/home/developer/b.md), done");
  });
});

describe("controls: a raw HTML region spans formatting parents", () => {
  it.each([
    ["opened inside bold, closed after it", `Note **x <code>** ${PATH} </code> after`],
    ["opened inside em, closed after it, path in bold", `Note *x <kbd>* **${PATH}** </kbd> after`],
    ["opened before bold, closed inside it", `Note <code> ${PATH} **x </code>** after`],
  ])("%s: no chip and no probe inside the region", async (_label, content) => {
    const readFile = probeRuntime();
    const view = render(<StreamdownMarkdown content={content} />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(fileChips(view.container)).toHaveLength(0);
    expect(view.container.textContent).toContain(PATH);
    expect(readFile).not.toHaveBeenCalled();
  });

  it("after a region closes inside a formatting parent, a later path links again", async () => {
    const later = "/home/developer/Projects/app/later.md";
    const readFile = probeRuntime();
    const view = render(<StreamdownMarkdown content={`Note <code> ${PATH} **x </code>** then ${later} done`} />);
    await expectChips(view.container, [later]);
    expect(readFile.mock.calls.map(([path]) => path)).not.toContain(PATH);
  });
});

describe("controls: opaque raw HTML and the row's budget", () => {
  it("inside a raw <a /> region the author's anchor is the only link: no generated chip inside it", async () => {
    probeRuntime();
    const view = render(<StreamdownMarkdown content={`Before <a href="https://example.org" /> **${PATH}** </a> after`} />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(view.container.querySelectorAll("a")).toHaveLength(1);
    expect(view.container.querySelectorAll("[data-lens-generated-punct], .lens-ref-slot, .lens-ref-plain")).toHaveLength(0);
  });

  it.each([
    ["<code />", `<code /> **${PATH}** </code>`],
    ["<pre />", `<pre /> _${PATH}_ </pre>`],
    ["<kbd />", `<kbd /> *${PATH}* </kbd>`],
    // Foreign tags whose "/>" is not a self-closing slash (as the source pass decides).
    ["<svg width=16/>", `<svg width=16/> **${PATH}** </svg>`],
    ['<svg data-x="/>">', `<svg data-x="/>"> **${PATH}** </svg>`],
  ])("a path inside a raw %s region stays text, with no chip and no file probe", async (_label, content) => {
    const readFile = probeRuntime();
    const view = render(<StreamdownMarkdown content={`Before ${content} after`} />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(fileChips(view.container)).toHaveLength(0);
    expect(view.container.textContent).toContain(PATH);
    expect(readFile).not.toHaveBeenCalled();
  });

  it("formatted paths count in the row's budget: over it they stay text with their punctuation; an authored link is unchanged", async () => {
    const paths = ["a", "b", "c", "d"].map((name) => `/home/developer/Projects/app/${name}.md`);
    const content = `${paths.map((path) => `**${path}**,`).join(" ")} and [spec](/home/developer/Projects/app/spec.md)`;
    const view = render(<ReferenceBudget limit={2}><StreamdownMarkdown content={content} /></ReferenceBudget>);
    await waitFor(() => expect(fileChips(view.container).map((chip) => chip.textContent)).toEqual([paths[0], paths[1], "spec"]));
    const plain = Array.from(view.container.querySelectorAll(".lens-ref-plain")).map((node) => node.textContent);
    expect(plain).toEqual([paths[2], paths[3]]);
    expect(view.container.textContent).toBe(`${paths.join(", ")}, and spec`);
  });
});
