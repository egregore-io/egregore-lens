// @vitest-environment jsdom
import { readFileSync, readdirSync } from "node:fs";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Documentation } from "./Documentation";
import { isWritten, pageAsText, pagesOf, type Block, type Words } from "./content";
import look from "../knowledge/look.json";
import { FILMS } from "./films/films";
import { SHELF, contentOf, readingPlace, search, sectionOf, sectionOfPage, sourceFiles } from "./shelf";

beforeAll(() => {
  Element.prototype.scrollTo ??= (() => {}) as never;
  Element.prototype.scrollIntoView ??= () => {};
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
});
afterEach(cleanup);

function Opened({ at, seen }: { at: string; seen?: (place: string) => void }) {
  const [place, setPlace] = useState(at);
  return <Documentation place={place} onPlace={next => { seen?.(next); setPlace(next); }} onRecords={() => seen?.("records")} />;
}
const everywhere = async () => (await Promise.all(SHELF.filter(isWritten).map(one => contentOf(one.id)))).flatMap(content => content.pages.map(page => ({ page, content })));
const blocksOf = (blocks: readonly Block[]): Block[] => blocks.flatMap(block => block.kind === "steps" ? [block, ...block.steps.flatMap(step => blocksOf(step.blocks))] : [block]);
const wordsOf = (block: Block): Words[] => "words" in block ? [block.words] : block.kind === "table" ? block.rows.flat() : block.kind === "list" ? [...block.items] : [];

describe("the pages", () => {
  it("are all there, and everything they point at exists", async () => {
    const all = await everywhere(), pages = new Set(all.map(({ page }) => page.id)), files = await sourceFiles(), missing: string[] = [];
    for (const one of SHELF) for (const entry of pagesOf(one)) if (entry.id && !pages.has(entry.id)) missing.push(`page ${entry.id}`);
    for (const { page, content } of all) {
      for (const block of blocksOf(page.parts.flatMap(part => part.blocks))) {
        if (block.kind === "drawing" && !content.drawings[block.id]) missing.push(`${page.id}: drawing ${block.id}`);
        if (block.kind === "film" && !(block.id in FILMS)) missing.push(`${page.id}: film ${block.id}`);
        for (const word of wordsOf(block).flat()) if (typeof word !== "string") {
          if ("page" in word && !pages.has(word.page)) missing.push(`${page.id}: page ${word.page}`);
          if ("file" in word && !files[word.file]) missing.push(`${page.id}: file ${word.file}`);
        }
      }
      for (const drawing of Object.values(content.drawings)) for (const file of Object.values(drawing.parts).flatMap(part => part.files ?? [])) if (!files[file]) missing.push(`drawing: file ${file}`);
    }
    expect(missing).toEqual([]);
  });
  it("open at their own address, and an address that names nothing opens the beginning", () => {
    expect(readingPlace(sectionOfPage("proxy"))).toMatchObject({ on: "page", page: "proxy", of: { id: "proxy" } });
    expect(readingPlace(sectionOf("sdk"))).toMatchObject({ on: "page", page: "sdk" });
    expect(readingPlace(sectionOf(null))).toEqual({ on: "shelf" });
    expect(readingPlace("knowledge-base/")).toMatchObject({ on: "beginning", of: { id: "nexus" } });
    expect(readingPlace("knowledge-base/nexus/no-such-page")).toMatchObject({ on: "beginning" });
  });
  it("can be handed to an agent as text, with the drawing told in words", async () => {
    const { page, content } = (await everywhere()).find(({ page: { id } }) => id === "daemon")!;
    const text = pageAsText(page, content.drawings);
    expect(text).toContain(page.title);
    expect(text).toMatch(/ -> /);
    expect(text).not.toContain("[object Object]");
  });
});

describe("the reader", () => {
  it("goes to the next page, and to another documentation", async () => {
    const seen = vi.fn();
    render(<Opened at={sectionOfPage("daemon")} seen={seen} />);
    expect(await screen.findByRole("heading", { level: 2, name: "The daemon" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Next/ }));
    expect(seen).toHaveBeenLastCalledWith(sectionOfPage("harness"));
    fireEvent.click(screen.getByRole("button", { name: "Nexus", expanded: false }));
    fireEvent.click(screen.getByRole("button", { name: /^SDK\s*Nexus as functions/ }));
    expect(await screen.findByRole("heading", { level: 2, name: "Start with the SDK" })).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "Pages of SDK" })).toBeTruthy();
  });
  it("finds a page of another documentation", async () => {
    render(<Opened at={sectionOfPage("daemon")} />);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search the documentation" }), { target: { value: "follow a session" } });
    fireEvent.click(within(screen.getByRole("navigation")).getByRole("button", { name: /SDK, Follow a session/ }));
    await waitFor(() => expect(screen.getByRole("navigation", { name: "Pages of SDK" })).toBeTruthy());
    expect(search("zzz", SHELF[0])).toEqual([]);
  });
  it("shows a file beside the page and gives it up with Escape", async () => {
    const { container } = render(<Opened at={sectionOfPage("daemon")} />);
    await screen.findByRole("heading", { level: 2, name: "The daemon" });
    const chip = container.querySelector<HTMLElement>(".docs-chip[title]")!;
    fireEvent.click(chip);
    const beside = screen.getByRole("complementary", { name: chip.title });
    await waitFor(() => expect(beside.querySelector("[data-meant]")).toBeTruthy());
    fireEvent.keyDown(beside, { key: "Escape" });
    expect(screen.queryByRole("complementary")).toBeNull();
  });
});

describe("the look", () => {
  it("has a value of its own for everything the pages use, so no theme shines through", () => {
    const here = "src/ui/extensions/project-wiki/", films = `${here}documentation/films/`;
    const files = [...readdirSync(films).filter(name => !name.includes(".test.")).map(name => films + name), ...["documentation/documentation.css", "documentation/Documentation.tsx", "knowledge/knowledge.css", "knowledge/drawing.css"].map(name => here + name)];
    const used = new Set(files.flatMap(file => [...readFileSync(file, "utf8").matchAll(/var\(--lens-([a-z0-9-]*[a-z0-9])/g)].map(([, name]) => name)));
    expect([...used].filter(name => !(name in look.dark))).toEqual([]);
    expect(Object.keys(look.light).filter(name => !(name in look.dark))).toEqual([]);
  });
  it("is worn inside the Knowledge Base only, until somebody chooses the theme of Lens", () => {
    const { container } = render(<Opened at="knowledge-base/all" />), worn = () => container.querySelector("[data-documentation-look]");
    expect(worn()?.contains(screen.getByRole("heading", { name: "Nerve Center" }))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Lens theme" }));
    expect(worn()).toBeNull();
    cleanup();
    expect(render(<Opened at={sectionOf(null)} />).container.querySelector("[data-documentation-look]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Own colours" }));
  });
});
