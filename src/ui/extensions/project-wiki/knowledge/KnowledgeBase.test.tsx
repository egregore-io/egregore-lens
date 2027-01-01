// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { GUIDES, guidesOf, hasDocumentation, isKnowledgePlace, knowledgePlace, knowledgeSection } from "./guides";
import { setBridgeFeatureEnabled } from "../../../../../plugins/lens.nexus/ui/bridgeSwitches";
import { KnowledgeBase } from "./KnowledgeBase";
import { FIGURES } from "./figures";
import { AGENT_PROGRAMS } from "./agentPrograms";
import { stopsOf } from "./AgentWays";
import { ENGRAVED } from "./InsideCamera";
import { drawingAsText, LINKS, PARTS, WAYS, WITHOUT } from "./drawingStory";
import { TOGETHER } from "./lensArchitecture";
import { flowAsText } from "./messageFlow";
import { colouredCode } from "./colouredCode";
import { DEVELOPER_PAGES } from "./developerPages";
import { readTheme } from "@/ui/theme-file/themeFile";
import { EXAMPLES, themePages } from "./themePages";
import { movedBy, THEME_TOKENS, tokenOf, wornBy } from "./tokenFacts";

beforeAll(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  vi.stubGlobal("CSS", { supports: () => false });
  window.matchMedia ??= (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as never;
  Element.prototype.scrollTo ??= (() => {}) as never;
  Element.prototype.scrollIntoView ??= () => {};
});

vi.mock("./cameraDrawing", () => ({ runCamera: () => () => {} }));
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
    const written = new Set([...DEVELOPER_PAGES, ...themePages(() => {})].map(page => page.id));
    const asked = GUIDES.flatMap(guide => guide.chapters.flatMap(chapter => chapter.questions.flatMap(question => question.page ?? [])));
    expect(asked.filter(page => !written.has(page))).toEqual([]);
  });
});

describe("each project has its own guides", () => {
  const names = (project?: string) => guidesOf(project).map(guide => guide.name);
  it("tells them by the project's name", () => {
    expect(names("Lens")).toEqual(["Lens", "Inside Lens", "Video editor"]);
    expect(names("Egregore Nexus")).toEqual([]);
    expect(["Egregore Nexus", "nexus", "Lens", "Harbour", undefined].filter(hasDocumentation)).toEqual(["Egregore Nexus", "nexus"]);
    expect(names("egregore-lens")).toEqual(names("Lens"));
    expect(names("Harbour")).toEqual([]);
    expect(names(undefined)).toEqual([]);
    expect(GUIDES.filter(guide => !guidesOf(guide.project).includes(guide))).toEqual([]);
  });
  it("never opens the guide of another project", () => {
    expect(knowledgePlace("knowledge-base/nexus/messages", LENS).guide).toBeNull();
  });
  it("shows the chapter when a saved address names a page of another guide, or none that exists", () => {
    const { rerender } = render(<Opened key="pactree" at="knowledge-base/pactree/developers/create-a-theme" guides={guidesOf("Pactree")} />);
    expect(screen.queryByRole("heading", { name: "Create a theme" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Developers" })).toBeTruthy();
    rerender(<Opened key="lens" at="knowledge-base/lens/themes/no-such-page" />);
    expect(screen.getByRole("button", { name: "Open Themes" })).toBeTruthy();
  });
  it("finds nothing of another project", () => {
    render(<Opened at={knowledgeSection()} />);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search the guides" }), { target: { value: "add an account" } });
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

describe("the guide inside the guide of Lens", () => {
  it("opens from the chapter Developers and leads back to it, and is not in the hand", () => {
    const seen = vi.fn();
    const { unmount } = render(<Opened at="knowledge-base/lens/developers" seen={seen} />);
    fireEvent.click(screen.getByRole("button", { name: "Open Developers" }));
    expect(seen).toHaveBeenLastCalledWith("knowledge-base/inside-lens");
    fireEvent.click(screen.getByRole("button", { name: "Lens" }));
    expect(seen).toHaveBeenLastCalledWith("knowledge-base/lens/developers");
    unmount();
    render(<Opened at={knowledgeSection()} />);
    expect(screen.queryByRole("button", { name: "Inside Lens" })).toBeNull();
  });
  it("can be found by its name", () => {
    const seen = vi.fn();
    render(<Opened at={knowledgeSection()} seen={seen} />);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search the guides" }), { target: { value: "inside lens" } });
    fireEvent.click(screen.getAllByRole("button", { name: /^Inside Lens/ })[0]);
    expect(seen).toHaveBeenLastCalledWith("knowledge-base/inside-lens");
  });
  it("has a sheet for every chapter of a guide with a figure, and none for others", () => {
    for (const [id, figure] of Object.entries(FIGURES)) {
      const chapters = GUIDES.find(guide => guide.id === id)!.chapters.map(chapter => chapter.id).sort();
      expect([...new Set(figure.sheets.map(sheet => sheet.chapter))].sort()).toEqual(chapters);
    }
  });
});

describe("the way into the camera", () => {
  it("goes one part on with the wheel and with the keys, and says in brackets what the part is", () => {
    const seen = vi.fn(), { container } = render(<Opened at="knowledge-base/inside-lens/overview" seen={seen} />);
    expect(screen.getByRole("heading", { name: "Vantage point" })).toBeTruthy();
    fireEvent.wheel(container.querySelector(".kb-camera")!, { deltaY: 120 });
    expect(seen).toHaveBeenLastCalledWith("knowledge-base/inside-lens/transport");
    fireEvent.keyDown(container.querySelector(".kb-camera")!, { key: "ArrowUp" });
    expect(seen).toHaveBeenLastCalledWith("knowledge-base/inside-lens/overview");
    fireEvent.click(screen.getByRole("button", { name: "Aperture (Transport)" }));
    fireEvent.click(screen.getByRole("button", { name: "Follow a message" }));
    return waitFor(() => expect(seen).toHaveBeenLastCalledWith("knowledge-base/inside-lens/transport/follow-a-message"));
  });
  it("opens nothing and shows the next part when one moves on while flying into a page", () => {
    vi.useFakeTimers();
    try {
      const seen = vi.fn(), { container } = render(<Opened at="knowledge-base/inside-lens/transport" seen={seen} />);
      const camera = () => container.querySelector(".kb-camera")!, later = () => act(() => { vi.advanceTimersByTime(2000); });
      const page = "knowledge-base/inside-lens/transport/follow-a-message";
      fireEvent.click(screen.getByRole("button", { name: "Follow a message" }));
      expect(camera().hasAttribute("data-leaving")).toBe(true);
      fireEvent.keyDown(screen.getByRole("button", { name: "Follow a message" }), { key: "ArrowDown" });
      expect(document.activeElement).toBe(camera());
      expect(camera().hasAttribute("data-leaving")).toBe(false);
      later();
      expect(screen.getByRole("heading", { name: "Lens groups" })).toBeTruthy();
      expect(camera().hasAttribute("data-leaving")).toBe(false);
      expect(seen).not.toHaveBeenCalledWith(page);

      // There and back again in time does not open it either. Asked for once more, it opens.
      fireEvent.keyDown(camera(), { key: "ArrowUp" });
      fireEvent.click(screen.getByRole("button", { name: "Follow a message" }));
      fireEvent.wheel(camera(), { deltaY: 120 });
      fireEvent.keyDown(camera(), { key: "ArrowUp" });
      later();
      expect(seen).not.toHaveBeenCalledWith(page);
      fireEvent.click(screen.getByRole("button", { name: "Follow a message" }));
      later();
      expect(seen).toHaveBeenLastCalledWith(page);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });
  it("engraves only functions one can read about", () => {
    const text = flowAsText();
    expect(ENGRAVED.front.filter(name => name !== "canonicalJson" && !text.includes(name))).toEqual([]);
  });
});

describe("the drawing of a message on its way", () => {
  const open = () => render(<Opened at="knowledge-base/inside-lens/overview/overview" />);
  const known = (id: string) => id === "program" || id in PARTS;
  it("names only parts it explains, on every way and for every agent program", () => {
    for (const { id } of AGENT_PROGRAMS) for (const way of WAYS) expect(way.steps(id).map(step => step[0]).filter(part => !known(part))).toEqual([]);
    expect(LINKS.flatMap(link => [link.from, link.to]).filter(part => !known(part))).toEqual([]);
  });
  it("ends every message in the PACT history", () => {
    for (const at of [0, 3]) expect(WAYS[at].steps("claude").map(step => step[0])).toContain("pact");
  });
  it("opens a part where it stands and explains what is inside", () => {
    const { container } = open();
    const head = container.querySelector<HTMLElement>('.kb-draw-card[data-of="bridge"] > button')!;
    fireEvent.click(head);
    expect(head.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(container.querySelector('[data-node="wal"]')!);
    expect(screen.getByText(PARTS.wal.says)).toBeTruthy();
  });
  it("says what stops without a part, and what goes on", () => {
    const { container } = open();
    fireEvent.click(screen.getByRole("button", { name: "the Gateway" }));
    expect(container.querySelector(".kb-draw-says")!.textContent).toContain(WITHOUT["the Gateway"].stops);
    expect(container.querySelector('[data-node="daemon"]')!.hasAttribute("data-gone")).toBe(false);
  });
  it("says that chats still take the other way only while the bridge is switched off for them", () => {
    const today = () => screen.queryByText(/chats in Lens still go through the Gateway/);
    setBridgeFeatureEnabled("history", true);
    setBridgeFeatureEnabled("send", true);
    open();
    expect(today()).toBeNull();
    cleanup();
    setBridgeFeatureEnabled("history", false);
    open();
    expect(today()).toBeTruthy();
    setBridgeFeatureEnabled("history", true);
  });
  it("says everything in the plain text too", () => {
    const text = drawingAsText();
    for (const part of Object.values(PARTS)) expect(text).toContain(part.says);
    for (const loss of Object.values(WITHOUT)) expect(text).toContain(loss.stays);
  });
});

describe("what Lens can do because Nexus carries it", () => {
  const { parts, lines, ways } = TOGETHER;
  it("names only parts it draws, and every step has a line to the one before", () => {
    for (const line of lines) expect([line.from, line.to].filter(id => !parts[id])).toEqual([]);
    const beside = (a: string, b: string) => lines.some(line => (line.from === a && line.to === b) || (line.from === b && line.to === a));
    expect(ways.flatMap(way => way.steps.slice(1).filter(([id], at) => !beside(way.steps[at][0], id)))).toEqual([]);
  });
  it("says what a part does and follows a way", () => {
    const { container } = render(<Opened at="knowledge-base/inside-lens/overview/together" />);
    const drawing = container.querySelector<HTMLElement>(".kb-arch")!, inside = within(drawing);
    fireEvent.click(inside.getByRole("button", { name: "Daemon" }));
    expect(inside.getByText(parts.nexus.says)).toBeTruthy();
    fireEvent.click(inside.getByRole("button", { name: ways[1].name }));
    expect(drawing.querySelectorAll("figcaption li")).toHaveLength(ways[1].steps.length);
  });
});

describe("the agents at the far end", () => {
  it("can be picked, and one can send something of one's own", async () => {
    vi.useFakeTimers();
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const { container } = render(<Opened at="knowledge-base/inside-lens/overview/overview" />);
    window.matchMedia = (() => ({ matches: true, addEventListener() {}, removeEventListener() {} })) as never;
    fireEvent.click(screen.getByRole("button", { name: "Codex" }));
    await pass(400);
    expect(container.querySelector(".kb-scene-turn header")!.textContent).toContain("Codex");
    fireEvent.change(screen.getByLabelText("Send your own"), { target: { value: "Good morning" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await pass(60_000);
    expect(container.querySelector(".kb-scene-chat")!.textContent).toContain("Good morning");
    expect(container.querySelector(".kb-scene-terminal")!.textContent).toContain("Good morning");
    cleanup();
    vi.useRealTimers();
    window.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as never;
  });
  it("have an adapter only where the program does not speak ACP itself", () => {
    const names = (id: string, mode: "headless" | "terminal") => stopsOf(AGENT_PROGRAMS.find(program => program.id === id)!, mode)?.stops.map(stop => stop.name) ?? null;
    expect(names("claude", "headless")).toEqual(["Nexus", "ACP engine", "Adapter", "Claude Code"]);
    expect(names("opencode", "headless")).toEqual(["Nexus", "ACP engine", "OpenCode"]);
    expect(names("codex", "terminal")).toEqual(["Nexus", "App server", "Codex", "Output reader"]);
    expect(names("pi", "headless")).toBeNull();
  });
});

describe("what the pages say about tokens", () => {
  it("uses only names Lens has", () => {
    expect(EXAMPLES.map(theme => readTheme(JSON.stringify(theme)).says)).toEqual(EXAMPLES.map(() => null));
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
    const file = JSON.stringify(EXAMPLES[1], null, 2);
    expect(text(colouredCode("theme.json", file))).toBe(file);
  });
});
