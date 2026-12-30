// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_PROGRAMS } from "../agentPrograms";
import { drawingAsText } from "../drawingStory";
import { guidesOf } from "../guides";
import { KnowledgeBase } from "../KnowledgeBase";
import { boxesOf, litIn } from "./flowChart";
import { linksOf, strokesOf, type Curve, type Ground, type Spot } from "./lines";
import { overviewReducer, planIn, startOf, type OverviewAction, type OverviewState } from "./state";
import { FAULTS, FLOW, isBack, isScreen, LOST, marksIn, PART_WORDS, PHONE, planOf, restOf, runsOf, seatOf, sheetsOf, sourceOf, STORIES, storySteps, usedSeats, WITHOUT, WRITE_UP } from "./story";

const host = vi.hoisted(() => ({ getProject: vi.fn(), readWorkspaceFile: vi.fn(), openFileInApp: vi.fn() }));
vi.mock("@/ui/extensions/host", async original => ({ ...(await original<object>()), ...host }));

const WAYS = STORIES.map((_, way) => way), AGENTS = AGENT_PROGRAMS.map(entry => entry.id);
const everyStory = WAYS.flatMap(way => AGENTS.map(agent => [way, agent] as const));

describe("the stories", () => {
  it("give every part they pass a place on a sheet and words of its own", () => {
    for (const [way, agent] of everyStory) {
      const plan = planOf(way, agent, null), sheets = sheetsOf(way, agent);
      for (const { id, back } of plan.whole) {
        expect(PART_WORDS[id], id).toBeTruthy();
        if (!isScreen(id)) expect(seatOf(sheets, id, back), `${STORIES[way].name}: ${id}`).toBeTruthy();
      }
    }
  });
  it("never put one part on the same seat twice", () => {
    for (const [way, agent] of everyStory) { const keys = sheetsOf(way, agent).flatMap(sheet => [...sheet.behind, ...sheet.front]).flatMap(seat => seat?.key ?? []); expect(new Set(keys).size).toBe(keys.length); }
  });
  it("reach Codex through its server and the others through their terminal", () => {
    const typed = (agent: string) => storySteps(0, agent).map(step => step.id).filter(id => id === "mux" || id === "server");
    expect(typed("codex")).toEqual(["server"]);
    expect(typed("claude")).toEqual(["mux"]);
  });
  it("turn back at the agent, and for an old chat at the history", () => {
    const first = planOf(0, "claude", null), old = planOf(1, "claude", null);
    expect(first.steps[first.turn].id).toBe("program");
    expect(old.steps[old.turn].id).toBe("pact");
    expect(isBack(first, first.turn)).toBe(false);
  });
  it("stop where a fault is caught and then show what one sees", () => {
    for (const [id, fault] of Object.entries(FAULTS)) {
      const { steps, whole } = planOf(0, "claude", id), refused = steps.findIndex(step => step.refused);
      expect(steps[refused].id).toBe(fault.at);
      expect(steps[refused - 1].id).toBe(fault.at);
      expect(steps.some(step => step.over)).toBe(id !== "agent");
      expect(whole).toHaveLength(storySteps(0, "claude").length);
    }
  });
  it("divide the slider into the processes without a gap", () => {
    for (const way of WAYS) { const { steps } = planOf(way, "claude", null), runs = runsOf(steps); expect(runs[0].from).toBe(0); expect(runs.at(-1)!.to).toBe(steps.length - 1); runs.slice(1).forEach((run, index) => expect(run.from).toBe(runs[index].to + 1)); }
  });
  it("leave more time for a longer sentence", () => {
    const plan = planOf(0, "claude", null), of = (id: string) => restOf(plan, plan.steps.findIndex(step => step.id === id));
    expect(of("list")).toBeGreaterThan(of("sock"));
  });
  it("know every part and process that can be missing", () => { expect(Object.keys(LOST).sort()).toEqual(Object.keys(WITHOUT).sort()); });
});

describe("the write-up", () => {
  it("marks only parts the first story shows, and says what a section shows", () => {
    const plan = planOf(0, "claude", null), texts = WRITE_UP.sections.flatMap(section => [...section.body ?? [], ...(section.steps ?? []).map(step => step[1]), section.after ?? ""]);
    const marks = texts.flatMap(text => marksIn(text).flatMap(piece => (typeof piece === "string" ? [] : piece)));
    expect(marks.length).toBeGreaterThan(8);
    for (const mark of marks) expect(plan.steps.some(step => step.id === mark.part), mark.word).toBe(true);
    for (const { show } of WRITE_UP.sections) { if (show.part) expect(PART_WORDS[show.part]).toBeTruthy(); if (show.fail) expect(FAULTS[show.fail]).toBeTruthy(); }
  });
  it("leaves the words around a mark as they are", () => {
    expect(marksIn("The {request signer|key} puts {it|wal:b} there.")).toEqual(["The ", { word: "request signer", part: "key", back: false }, " puts ", { word: "it", part: "wal", back: true }, " there."]);
  });
});

describe("the flow of one process", () => {
  const nodes = Object.values(FLOW).flatMap(process => [...process.in, ...process.back]);
  it("explains every box and can play every refusal it offers", () => {
    for (const node of nodes) if (typeof node !== "string") { expect(PART_WORDS[node.part]).toBeTruthy(); if (node.no?.fail) expect(FAULTS[node.no.fail]).toBeTruthy(); }
  });
  it("keeps its boxes apart", () => {
    for (const process of Object.values(FLOW)) for (const list of [process.in, process.back]) { const { boxes, height } = boxesOf(list); boxes.slice(1).forEach((box, index) => expect(box.y - box.half - boxes[index].y - boxes[index].half).toBe(40)); expect(height).toBeGreaterThan(boxes.at(-1)!.y); }
  });
  it("lights the refusal the message has met", () => {
    const plan = planOf(0, "claude", "old"), at = plan.steps.findIndex(step => step.refused), { hit, lit, pick } = litIn({ place: "nexus", direction: "in", pick: null }, plan, at, "old");
    const node = FLOW.nexus.in[hit];
    expect(typeof node !== "string" && node.no?.fail).toBe("old");
    expect([lit, pick]).toEqual([hit, hit]);
  });
  it("shows the files and lines of the page that follows a message", () => {
    expect(sourceOf("check").code).toContain("verify_proof");
    expect(sourceOf("route").code).toBeNull();
    expect(sourceOf("list").file).toBe("electron/bridgeLiveHost.cjs");
  });
});

/** The sheets as they lie on the screen, seen from straight ahead. */
function groundOf(way: number): Ground {
  const spots = new Map<string, Spot>(), sheets = sheetsOf(way, "claude"), lean = ([x, y]: readonly [number, number], up: number) => { const turn = 23 * Math.PI / 180; return [400 + (x * Math.cos(turn) + y * Math.sin(turn)) * .7, 400 + (y * Math.cos(turn) - x * Math.sin(turn)) * .574 * .7 - up] as const; };
  sheets.forEach((sheet, index) => [sheet.behind, sheet.front].forEach((row, line) => {
    const wide = Math.min(210, (744 - 20 * (row.length - 1)) / row.length), gap = row.length > 1 ? (744 - wide * row.length) / (row.length - 1) : 0;
    row.forEach((seat, at) => { if (!seat) return; const [x, y] = lean([-372 + wide / 2 + at * (wide + gap), line ? 27 : -65], ((sheets.length - 1) / 2 - index) * 228 * .819 * .7); spots.set(seat.key, { x, y, w: wide * .66, h: 60 }); });
  }));
  return { spots, chat: { x: 40, y: 150, w: 210, h: 330 }, term: { x: 40, y: 640, w: 210, h: 330 }, wide: true, middle: 400, front: null };
}
const pointsOf = ([x0, y0, x1, y1, x2, y2, x3, y3]: Curve) => Array.from({ length: 41 }, (_, index) => { const t = index / 40, q = 1 - t; return [q ** 3 * x0 + 3 * q * q * t * x1 + 3 * q * t * t * x2 + t ** 3 * x3, q ** 3 * y0 + 3 * q * q * t * y1 + 3 * q * t * t * y2 + t ** 3 * y3] as const; });
function cross(a: Curve, b: Curve): boolean {
  const p = pointsOf(a), q = pointsOf(b), side = (m: readonly [number, number], n: readonly [number, number], o: readonly [number, number]) => (n[0] - m[0]) * (o[1] - m[1]) - (n[1] - m[1]) * (o[0] - m[0]);
  for (let i = 0; i < 40; i += 1) for (let k = 0; k < 40; k += 1) if (side(p[i], p[i + 1], q[k]) * side(p[i], p[i + 1], q[k + 1]) < 0 && side(q[k], q[k + 1], p[i]) * side(q[k], q[k + 1], p[i + 1]) < 0) return true;
  return false;
}
describe("the lines", () => {
  const strong = (way: number) => { const plan = planOf(way, "claude", null), links = linksOf(plan, sheetsOf(way, "claude"), 0, null, null).filter(link => link.to !== "term"); return strokesOf(links, groundOf(way)).filter(stroke => stroke.arrow); };
  it("do not cross when one writes from the phone, though the way passes the Gateway twice", () => {
    const strokes = strong(PHONE), crossed = strokes.flatMap((a, index) => strokes.slice(index + 1).filter(b => cross(a.curve, b.curve)).map(b => [a, b]));
    expect(strokes.length).toBeGreaterThan(12);
    expect(crossed).toEqual([]);
  });
  it("go in on one side and come back on the other", () => {
    const sheets = sheetsOf(PHONE, "claude"), { spots } = groundOf(PHONE), gate = (back: boolean) => spots.get(seatOf(sheets, "gateway", back)!)!.x;
    expect(gate(false)).toBeGreaterThan(400);
    expect(gate(true)).toBeLessThan(400);
  });
  it("leave out what is missing, and stay weak where a fault stops the message", () => {
    const sheets = sheetsOf(0, "claude"), plan = planOf(0, "claude", null);
    expect(linksOf(plan, sheets, 0, null, "the bridge").some(link => `${link.from} ${link.to}`.includes("bridge:"))).toBe(false);
    const wrong = planOf(0, "claude", "changed"), last = linksOf(wrong, sheets, wrong.steps.length - 1, "changed", null);
    expect(last.at(-1)).toMatchObject({ to: "chat", tone: "bad" });
    expect(last.slice(0, -1).every(link => link.soft)).toBe(true);
  });
  it("light up only the one the message is on", () => {
    const plan = planOf(0, "claude", null), sheets = sheetsOf(0, "claude");
    expect(linksOf(plan, sheets, 5, null, null).filter(link => link.runs).map(link => link.to)).toEqual([seatOf(sheets, plan.steps[5].id, false)]);
    expect(usedSeats(plan, sheets).size).toBeGreaterThan(14);
  });
});

describe("one state for the text and the drawing", () => {
  const after = (...actions: OverviewAction[]) => actions.reduce(overviewReducer, startOf(false, true)), partOf = (state: OverviewState) => planIn(state).steps[state.at].id;
  it("shows what one reads, until somebody uses the drawing", () => {
    expect(partOf(after({ type: "read", section: "four" }))).toBe("main");
    const own = after({ type: "read", section: "four" }, { type: "touch" }, { type: "go", at: 8 }, { type: "read", section: "up" });
    expect([partOf(own), own.section]).toEqual(["check", "up"]);
    expect(partOf(overviewReducer(own, { type: "follow" }))).toBe("hub");
  });
  it("begins just before a fault and stops at its end", () => {
    let state = after({ type: "story", fault: "twice" });
    expect(state.at).toBe(0);
    state = after({ type: "show", shows: { fail: "twice", play: true } });
    expect(planIn(state).steps[state.at + 1].refused).toBe(true);
    for (let more = 0; more < 5; more += 1) state = overviewReducer(state, { type: "tick" });
    expect([state.playing, planIn(state).steps[state.at].over]).toEqual([false, true]);
  });
  it("takes the open window along to the next process", () => {
    const state = after({ type: "open", place: "main", part: "line" }, { type: "go", at: 5 });
    expect(state.inside).toEqual({ place: "bridge", direction: "in", pick: null });
  });
  it("begins again after the last step", () => { const plan = planIn(after()), end = after({ type: "go", at: 999 }, { type: "play" }); expect(end).toMatchObject({ at: 0, playing: true }); expect(plan.steps.length).toBeGreaterThan(1); });
});

describe("the page", () => {
  let watched: ((entries: { target: Element; isIntersecting: boolean }[]) => void)[] = [];
  beforeAll(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
    vi.stubGlobal("IntersectionObserver", class { constructor(tell: never) { watched.push(tell); } observe() {} disconnect() {} unobserve() {} });
    vi.stubGlobal("CSS", { supports: () => false });
    Element.prototype.scrollTo ??= (() => {}) as never;
    Element.prototype.scrollIntoView ??= () => {};
    Element.prototype.setPointerCapture ??= () => {};
    Element.prototype.hasPointerCapture ??= () => false;
  });
  beforeEach(() => { watched = []; localStorage.clear(); window.matchMedia = (() => ({ matches: true, addEventListener() {}, removeEventListener() {} })) as never; host.getProject.mockResolvedValue({ resources: [{ path: "/code/lens/" }] }); host.readWorkspaceFile.mockResolvedValue({}); host.openFileInApp.mockReset(); });
  afterEach(cleanup);
  function Page({ seen }: { seen?: (place: string) => void }) { const [place, setPlace] = useState("knowledge-base/inside-lens/overview/overview"); return <KnowledgeBase guides={guidesOf("Lens")} place={place} projectId="lens" onPlace={next => { seen?.(next); setPlace(next); }} onRecords={() => {}} />; }
  const says = () => document.querySelector(".kbo-says h4")!.textContent, slider = () => screen.getByRole("slider", { name: "The way of the message" });

  it("is real text with a heading for every section, and leads on", () => {
    const seen = vi.fn(); render(<Page seen={seen} />);
    expect(screen.getAllByRole("heading", { level: 3 }).map(entry => entry.textContent)).toEqual(WRITE_UP.sections.map(section => section.title));
    fireEvent.click(within(screen.getByRole("navigation", { name: "Read on" })).getByRole("button", { name: /^Follow a message/ }));
    expect(seen).toHaveBeenLastCalledWith("knowledge-base/inside-lens/transport/follow-a-message");
  });
  it("shows the part behind a marked word", () => {
    render(<Page />);
    fireEvent.click(screen.getByRole("button", { name: "request signer" }));
    expect(says()).toBe(PART_WORDS.key.name);
    expect(screen.getByRole("button", { name: "request signer" })).toBeTruthy();
  });
  it("goes along with the section one reads and offers to do so again", () => {
    render(<Page />);
    const read = (id: string) => act(() => watched.at(-1)!([{ target: document.querySelector('[data-part="four"]')!, isIntersecting: true }, { target: document.querySelector(`[data-part="${id}"]`)!, isIntersecting: true }]));
    read("four"); expect(says()).toBe(PART_WORDS.main.name);
    fireEvent.pointerDown(slider(), { clientX: 0, pointerId: 1 });
    read("down"); expect(says()).not.toBe(PART_WORDS.key.name);
    fireEvent.click(screen.getByRole("button", { name: "Follow the text again" }));
    expect(says()).toBe(PART_WORDS.key.name);
  });
  it("can be moved with the keys", () => {
    render(<Page />);
    fireEvent.keyDown(slider(), { key: "End" }); expect(slider().getAttribute("aria-valuenow")).toBe(slider().getAttribute("aria-valuemax"));
    fireEvent.keyDown(slider(), { key: "Home" }); fireEvent.keyDown(slider(), { key: "ArrowRight" });
    expect(slider().getAttribute("aria-valuetext")).toBe(PART_WORDS.list.name);
    fireEvent.keyDown(slider(), { key: " " });
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
  });
  it("opens the window of a process, takes the focus in and gives it back", () => {
    render(<Page />);
    const tile = document.querySelector<HTMLElement>('[data-seat="nexus:o:once"]')!;
    tile.focus(); fireEvent.click(tile);
    const dialog = screen.getByRole("dialog", { name: "Nexus" });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(within(dialog).getByText(PART_WORDS.once.why)).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Nexus" })).toBeNull();
    expect(document.activeElement).toBe(tile);
  });
  it("opens a file only when the repository is on this computer", async () => {
    render(<Page />);
    const open = () => fireEvent.click(document.querySelector('[data-seat="main:o:list"]')!);
    open(); fireEvent.click(await screen.findByRole("button", { name: "Open file" }));
    expect(host.openFileInApp).toHaveBeenCalledWith("/code/lens/electron/bridgeLiveHost.cjs");
    cleanup(); host.readWorkspaceFile.mockRejectedValue(new Error("not there")); host.readWorkspaceFile.mockClear();
    render(<Page />); open();
    await waitFor(() => expect(host.readWorkspaceFile).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "Open file" })).toBeNull();
  });
  it("becomes large and small again with Escape", () => {
    render(<Page />);
    fireEvent.click(screen.getByRole("button", { name: "Make it large" }));
    expect(document.querySelector(".kbo")!.hasAttribute("data-large")).toBe(true);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(document.querySelector(".kbo")!.hasAttribute("data-large")).toBe(false);
  });
  it("sends what one writes and shows it with the chosen agent", () => {
    render(<Page />);
    fireEvent.click(within(screen.getAllByRole("group", { name: "Agent program" })[0]).getByRole("button", { name: "Codex" }));
    expect(document.querySelector('[data-screen="term"] header')!.textContent).toContain("Codex");
    fireEvent.change(screen.getByLabelText("Write to the agent"), { target: { value: "Good morning" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(document.querySelector('[data-screen="chat"]')!.textContent).toContain("Good morning");
  });
  it("gives the whole drawing as text for a model, and says so", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<Page />);
    fireEvent.click(screen.getByRole("button", { name: STORIES[0].name }));
    fireEvent.click(await screen.findByRole("button", { name: "Copy for an LLM" }));
    expect(await screen.findByRole("button", { name: "Copied" })).toBeTruthy();
    expect(writeText).toHaveBeenCalledWith(drawingAsText());
  });
  it("says what stops without a part, and what goes on", async () => {
    render(<Page />);
    fireEvent.click(screen.getByRole("button", { name: STORIES[0].name }));
    fireEvent.click(await screen.findByRole("button", { name: "Without the Gateway" }));
    expect(document.querySelector(".kbo-says")!.textContent).toContain(WITHOUT["the Gateway"].stops);
    expect(document.querySelectorAll(".kbo-tile[data-lost]")).toHaveLength(2);
  });
});
