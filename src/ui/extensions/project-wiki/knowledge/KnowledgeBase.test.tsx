// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { GUIDES, guidesOf, isKnowledgePlace, knowledgePlace, knowledgeSection } from "./guides";
import { KnowledgeBase } from "./KnowledgeBase";
import { colouredCode } from "./colouredCode";
import { COMPLETE_THEME, themePages } from "./themePages";
import { movedBy, THEME_TOKENS, tokenOf, unknownToken, wornBy } from "./tokenFacts";

beforeAll(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  vi.stubGlobal("CSS", { supports: () => false });
  window.matchMedia ??= (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as never;
  Element.prototype.scrollTo ??= (() => {}) as never;
});

afterEach(cleanup);

const LENS = guidesOf("Lens");
function Opened({ at, seen, guides = LENS }: { at: string; seen?: (place: string) => void; guides?: typeof LENS }) {
  const [place, setPlace] = useState(at);
  return <KnowledgeBase guides={guides} place={place} onPlace={next => { seen?.(next); setPlace(next); }} onRecords={() => seen?.("records")} />;
}

describe("the address of a guide", () => {
  it("names the guide, the chapter and the page, and finds them again", () => {
    const section = knowledgeSection("lens", "themes", "create-a-theme");
    expect(isKnowledgePlace(section)).toBe(true);
    expect(isKnowledgePlace("plans")).toBe(false);
    expect(isKnowledgePlace(knowledgeSection())).toBe(true);
    expect(knowledgePlace(knowledgeSection())).toEqual({ guide: null, chapter: 0, page: null });
    const { guide, chapter, page } = knowledgePlace(section);
    expect([guide?.name, guide?.chapters[chapter].name, page]).toEqual(["Lens", "Themes", "create-a-theme"]);
  });
  it("leaves every name a project can give its own section to that section", () => {
    // docs.py, _SECTION_ID_RE: what the project's own sections may be called.
    const ownSection = /^[a-z0-9][a-z0-9-]{0,63}$/;
    expect(isKnowledgePlace("knowledge-base")).toBe(false);
    for (const place of [knowledgeSection(), ...GUIDES.map(guide => knowledgeSection(guide.id))]) expect(ownSection.test(place)).toBe(false);
  });
  it("opens the hand for a guide nobody knows", () => {
    expect(knowledgePlace("knowledge-base/none/start")).toEqual({ guide: null, chapter: 0, page: null });
  });
  it("asks only for pages that exist", () => {
    const written = new Set(themePages(() => {}).map(page => page.id));
    const asked = GUIDES.flatMap(guide => guide.chapters.flatMap(chapter => chapter.questions.flatMap(question => question.page ?? [])));
    expect(asked.filter(page => !written.has(page))).toEqual([]);
  });
});

describe("each project has its own guides", () => {
  const names = (project?: string) => guidesOf(project).map(guide => guide.name);
  it("tells them by the project's name", () => {
    expect(names("Lens")).toEqual(["Lens", "Video editor"]);
    expect(names("Egregore Nexus")).toEqual(["Nexus", "Accounts", "Proxy"]);
    expect(names("egregore-lens")).toEqual(names("Lens"));
    expect(names("Harbour")).toEqual([]);
    expect(names(undefined)).toEqual([]);
    expect(GUIDES.filter(guide => !guidesOf(guide.project).includes(guide))).toEqual([]);
  });
  it("never opens the guide of another project", () => {
    expect(knowledgePlace("knowledge-base/nexus/messages", LENS).guide).toBeNull();
  });
  it("shows the chapter when a saved address names a page of another guide, or none that exists", () => {
    const { rerender } = render(<Opened key="nexus" at="knowledge-base/nexus/messages/create-a-theme" guides={guidesOf("Nexus")} />);
    expect(screen.queryByRole("heading", { name: "Create a theme" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Messages" })).toBeTruthy();
    rerender(<Opened key="lens" at="knowledge-base/lens/themes/no-such-page" />);
    expect(screen.getByRole("button", { name: "Open Themes" })).toBeTruthy();
  });
  it("finds nothing of another project", () => {
    render(<Opened at={knowledgeSection()} />);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search the guides" }), { target: { value: "nexus" } });
    expect(screen.getByText("Nothing found.")).toBeTruthy();
  });
  it("opens the only guide of a project at once", () => {
    render(<Opened at={knowledgeSection()} guides={guidesOf("Pactree")} />);
    expect(screen.getByRole("navigation", { name: "Chapters" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "All guides" })).toBeNull();
  });
});

describe("the Knowledge Base", () => {
  it("opens the page of the chapter one is in with a press on the window, and goes back to it", () => {
    const seen = vi.fn();
    render(<Opened at="knowledge-base/lens/themes" seen={seen} />);
    fireEvent.click(screen.getByRole("button", { name: "Open Themes" }));
    expect(seen).toHaveBeenLastCalledWith("knowledge-base/lens/themes/create-a-theme");
    expect(screen.getByRole("heading", { name: "Create a theme" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Lens, Themes" }));
    expect(seen).toHaveBeenLastCalledWith("knowledge-base/lens/themes");
  });
  it("says so where nothing is written yet, and opens nothing", () => {
    const seen = vi.fn();
    render(<Opened at="knowledge-base/lens/chats" seen={seen} />);
    fireEvent.click(screen.getByRole("button", { name: "Chats: not written yet" }));
    expect(seen).not.toHaveBeenCalled();
  });
  it("changes the chapter by its name", () => {
    render(<Opened at="knowledge-base/lens/chats" />);
    fireEvent.click(within(screen.getByRole("navigation", { name: "Chapters" })).getByRole("button", { name: "Themes" }));
    expect(screen.getByRole("button", { name: "Open Themes" })).toBeTruthy();
  });
  it("finds a page and leads back to the records", () => {
    const seen = vi.fn();
    render(<Opened at={knowledgeSection()} seen={seen} />);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search the guides" }), { target: { value: "token reference" } });
    fireEvent.click(screen.getByRole("button", { name: /^Token reference/ }));
    expect(seen).toHaveBeenLastCalledWith("knowledge-base/lens/themes/token-reference");
    fireEvent.click(screen.getByRole("button", { name: "Reports and Records" }));
    expect(seen).toHaveBeenLastCalledWith("records");
  });
});

describe("what the pages say about tokens", () => {
  it("uses only names Lens has", () => {
    expect(unknownToken(COMPLETE_THEME)).toBeNull();
    expect(unknownToken(":root { --lens-acent: red; }")).toBe("--lens-acent");
    expect(THEME_TOKENS.every(token => tokenOf(token.name) === token)).toBe(true);
    expect(movedBy("--lens-text-primary")).toBeGreaterThan(movedBy("--lens-bg-primary"));
  });
  it("keeps a written theme inside its example", () => {
    expect(wornBy("first", ":root { --lens-accent: red; }")).toContain('@scope (.kb-wear[data-wears="first"])');
    expect(wornBy("first", ":root { color: red; } } body { display: none; }")).toBe("");
    const worn = wornBy("first", '@import "https://example.org/a.css"; :root { background: url(https://example.org/a.png); }');
    expect(worn).not.toContain("example.org");
  });
  it("colours code without changing a letter", () => {
    const text = (nodes: ReturnType<typeof colouredCode>) => nodes.map(node => (typeof node === "string" ? node : (node as { props: { children: string } }).props.children)).join("");
    expect(text(colouredCode("theme.css", COMPLETE_THEME))).toBe(COMPLETE_THEME);
  });
});
