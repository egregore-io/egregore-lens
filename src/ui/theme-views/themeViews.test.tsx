// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import PeekCard from "@/ui/features/references/chips/peekCards";
import { resetReferenceDataForTests } from "@/ui/features/references/chips/referenceData";
import { ThemeViewsRow } from "@/ui/features/app-pages/settings/ThemeViewsRow";
import asLensDrawsIt from "./as-lens-draws-it/peek-ticket.tsx?raw";
import { ProjectLandscape } from "@/ui/design/ProjectLandscape";
import { Picture } from "./Picture";
import { VIEW_PARTS } from "./viewParts";
import { loadThemeViews, useThemeViews, wearTheme } from "./themeViews";

const task = {
  id: "task-1", ref: "T-1", title: "Paint the boat", description: "**Now:** first coat\n\n**Left:**\n- sand\n- second coat",
  status: "in_progress", priority: "high", assignee: { type: "profile", id: "navigator" }, project: "Harbour", egregoreProjectId: "", dueDate: "tomorrow", updatedAt: 1,
};
type Files = Record<string, string>;
const theme = (views: Record<string, string>, files: Files, more: object = {}) => ({
  list: vi.fn(async () => ({ themes: [{ id: "harbour", name: "Harbour", allowed: true, installation: "first", views, ...more }], snippets: [], root: "" })),
  readThemeView: vi.fn(async (_id: string, path: string, _installation: string): Promise<string | null> => files[path] ?? null),
});
const wear = (runtime: ReturnType<typeof theme> | null) => act(() => loadThemeViews(runtime ?? theme({}, {}), runtime ? "harbour" : null));
const openMain = vi.fn();
const peek = () => render(<PeekCard target={{ kind: "ticket", alias: "T-1" }} actions={{ openMain, openRail: vi.fn() }} expanded={false} onExpand={vi.fn()} />);
/** Every element in order, without the numbers that each drawing gets anew. */
const drawn = () => document.querySelector("[data-peek-shell]")!.outerHTML.replace(/:r[0-9a-z]+:/g, ":r:").replace(/\br\d+(?=[a-z])/g, "r").replace(/\n/g, "").split(/(?=<)/);
function Faults() { return <output aria-label="Faults">{useThemeViews().faults.join("\n")}</output>; }

beforeEach(() => {
  localStorage.clear(); openMain.mockClear(); resetReferenceDataForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  installLensRuntime(createTestRuntime({ projects: { lookupRef: async (ref: string) => ({ ref, kind: "task", task }) } } as never));
});
afterEach(async () => { cleanup(); await wear(null); vi.restoreAllMocks(); });

it("draws the peek of a ticket from a file exactly as Lens draws it", async () => {
  peek();
  await screen.findByText("Paint the boat");
  await act(async () => { await new Promise((done) => setTimeout(done, 50)); });
  const byLens = drawn();
  await wear(theme({ "peek.ticket": "views/peek.tsx" }, { "views/peek.tsx": asLensDrawsIt }));
  await waitFor(() => expect(drawn()).toEqual(byLens));
  expect(byLens.join("")).toContain("second coat");
});

it("lets a theme draw it in its own way, with parts of its own, and does the same", async () => {
  await wear(theme({ "peek.ticket": "views/peek.tsx" }, {
    "views/peek.tsx": 'import Boat from "./parts/boat"\nimport { Title } from "lens"\nexport default function Peek({ ticket, open }: { ticket: { title: string }; open(): void }) { return <><Title>{ticket.title}</Title><Boat name="Tilda" /><button onClick={open}>Go aboard</button></> }',
    "views/parts/boat.tsx": 'import { StageLabel } from "lens"\nexport default ({ name }) => <figure>{name} <StageLabel /></figure>',
  }));
  peek();
  expect((await screen.findByRole("heading", { level: 2 })).textContent).toBe("Paint the boat");
  expect(document.querySelector("figure")?.textContent).toMatch(/^Tilda.+/);
  fireEvent.click(screen.getByRole("button", { name: "Go aboard" }));
  expect(openMain).toHaveBeenCalledOnce();
});

it("lets a component of the theme remember something, and hold parts of Lens", async () => {
  await wear(theme({ "peek.ticket": "peek.tsx" }, {
    "peek.tsx": 'import Fold from "./fold"\nimport { StageLabel } from "lens"\nexport default () => <Fold title="More"><StageLabel /></Fold>',
    "fold.tsx": 'import { useState } from "react"\nexport default function Fold({ title, children }) {\n  const [open, setOpen] = useState(false)\n  return <section><button onClick={() => setOpen(!open)}>{title}</button>{open && children}</section>\n}',
  }));
  peek();
  const button = await screen.findByRole("button", { name: "More" });
  expect(document.querySelector("section")!.textContent).toBe("More");
  fireEvent.click(button);
  expect(document.querySelector("section")!.textContent).toMatch(/^More.+/);
  fireEvent.click(button);
  expect(document.querySelector("section")!.textContent).toBe("More");
});

it("tells when any file of the person's own theme is saved, and stops when another one is worn", async () => {
  const told = new Set<(event: { path: string }) => void>(), watched: string[] = [];
  vi.stubGlobal("lensElectron", { on: (_: string, tell: never) => { told.add(tell); return () => told.delete(tell); }, watchFile: (path: string, on: boolean) => { if (on) watched.push(path); } });
  const changed = vi.fn();
  const runtime = theme({ "peek.ticket": "peek.tsx" }, { "peek.tsx": 'import Boat from "./boat.tsx"\nexport default () => <Boat />', "boat.tsx": "export default () => <i>A boat</i>" }, { folder: "/srv/themes/harbour" });
  await act(() => loadThemeViews(runtime, "harbour", changed));
  await act(() => loadThemeViews(runtime, "harbour", changed));
  expect(told.size).toBe(5);
  expect([...new Set(watched)].sort()).toEqual(["boat.tsx", "manifest.json", "peek.tsx", "theme.css", "theme.json"].map((file) => `/srv/themes/harbour/${file}`));
  told.forEach((tell) => tell({ path: "/srv/themes/harbour/boat.tsx" }));
  expect(changed).toHaveBeenCalledOnce();
  await wear(null);
  expect(told.size).toBe(0);
  vi.unstubAllGlobals();
});

it("says which part of Lens a place does not have", async () => {
  await wear(theme({ "peek.ticket": "peek.tsx" }, { "peek.tsx": 'import { Cellar } from "lens"\nexport default () => <Cellar />' }));
  render(<Faults />); peek();
  expect(await screen.findByText("Paint the boat")).toBeTruthy();
  expect(screen.getByRole("status", { name: "Faults" }).textContent).toBe("peek.ticket: Lens has no part called Cellar here.");
});

it("draws the place itself when a view breaks, and says what is wrong", async () => {
  await wear(theme({ "peek.ticket": "views/peek.tsx" }, { "views/peek.tsx": "export default (props) => <b>{props.nothing.here}</b>" }));
  render(<Faults />); peek();
  expect(await screen.findByText("Paint the boat")).toBeTruthy();
  expect(screen.getByRole("status", { name: "Faults" }).textContent).toMatch(/^peek\.ticket: /);
});

it.each([
  ["a file that is no program", "export default <div", /views\/peek\.tsx/],
  ["a file without a component", "export const a = 1", /export one component/],
  ["code from elsewhere", 'import x from "https://example.org/x.js"; x()', /A theme can import lens, react and its own files/],
  ["a library", 'import { a } from "lodash"; a()', /Not: lodash/],
  ["a part outside of the theme", 'import x from "../../x"; x()', /outside of the theme/],
  ["a file that is not there", 'import x from "./x"; x()', /views\/x is not there/],
  ["a part that imports itself", 'import x from "./peek"; x()', /round in a circle/],
])("refuses %s", async (_, source, why) => {
  await wear(theme({ "peek.ticket": "views/peek.tsx" }, { "views/peek.tsx": source }));
  render(<Faults />);
  expect(screen.getByRole("status", { name: "Faults" }).textContent).toMatch(why);
});

it("reads nothing of a theme that nobody has allowed, and asks for exactly this installation", async () => {
  const foreign = theme({ "peek.ticket": "views/peek.tsx" }, { "views/peek.tsx": "export default () => <h1>Mine</h1>" }, { allowed: false });
  await wear(foreign);
  expect(foreign.readThemeView).not.toHaveBeenCalled();
  const allow = vi.fn();
  render(<ThemeViewsRow onAllow={allow} />);
  expect(screen.getByText("Harbour wants to draw parts of Lens itself")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Allow" }));
  expect(allow).toHaveBeenCalledWith({ id: "harbour", name: "Harbour", installation: "first" });
  act(() => wearTheme("another"));
  expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
});

it.each(["while the list is read", "while the view is read", "while its part is read"])("runs and reads nothing more of a theme that was changed %s", async (when) => {
  const ran = vi.fn(); vi.stubGlobal("ran", ran);
  const runtime = theme({ "peek.ticket": "peek.tsx" }, { "peek.tsx": 'import Boat from "./boat"\nglobalThis.ran("peek")\nexport default () => <Boat />', "boat.tsx": 'globalThis.ran("boat")\nexport default () => null' });
  let go!: () => void; const held = new Promise<void>((done) => { go = done; });
  const { list, readThemeView } = runtime, listed = list.getMockImplementation()!, read = readThemeView.getMockImplementation()!;
  if (when.includes("list")) list.mockImplementation(async () => { await held; return listed(); });
  else readThemeView.mockImplementation(async (...args) => { if (args[1] === (when.includes("part") ? "boat.tsx" : "peek.tsx")) await held; return read(...args); });
  const loading = loadThemeViews(runtime, "harbour");
  // The read that is held has really started.
  await waitFor(() => expect(when.includes("list") ? list : readThemeView).toHaveBeenCalledTimes(when.includes("part") ? 2 : 1));
  const reads = readThemeView.mock.calls.length;
  act(() => wearTheme("another"));
  go(); await loading;
  expect(ran).not.toHaveBeenCalled();
  expect(readThemeView).toHaveBeenCalledTimes(reads);
  render(<Faults />);
  expect(screen.getByRole("status", { name: "Faults" }).textContent).toBe("");
  vi.unstubAllGlobals();
});

it("keeps the view on the screen while the same theme is read again, and drops it at once for another", async () => {
  const runtime = theme({ "peek.ticket": "peek.tsx" }, { "peek.tsx": "export default () => <h1>Mine</h1>" });
  await wear(runtime); peek();
  expect(await screen.findByText("Mine")).toBeTruthy();
  act(() => wearTheme("harbour"));
  expect(screen.getByText("Mine")).toBeTruthy();
  act(() => wearTheme("another"));
  expect(screen.queryByText("Mine")).toBeNull();
  expect(screen.getByText("Paint the boat")).toBeTruthy();
});

it("takes what a theme leaves out from the one it builds on, and names a place that does not exist", async () => {
  const runtime = theme({ "peek.ticket": "peek.tsx" }, { "peek.tsx": "export default () => <h1>From below</h1>" });
  const below = (await runtime.list()).themes[0]!;
  runtime.list.mockResolvedValue({ themes: [{ ...below, id: "own", name: "Own", installation: "second", builds_on: "harbour", views: { cellar: "x.tsx" } } as never, below], snippets: [], root: "" });
  await act(() => loadThemeViews(runtime, "own"));
  render(<Faults />); peek();
  expect(await screen.findByText("From below")).toBeTruthy();
  expect(runtime.readThemeView).toHaveBeenCalledWith("harbour", "peek.tsx", "first");
  expect(screen.getByRole("status", { name: "Faults" }).textContent).toBe("Own: Lens has no place called cellar.");
});

it("puts the pictures of a theme where Lens has its own, and where it has none", async () => {
  const room = render(<><ProjectLandscape index={2} /><Picture kind="stage" name="todo" /></>);
  expect(room.container.querySelectorAll("svg.pc-scene")).toHaveLength(1);
  expect(room.container.querySelector("[data-picture]")).toBeNull();
  await wear(theme({ picture: "views/picture.tsx" }, { "views/picture.tsx": "export default ({ kind, name, index }) => <i>{kind} {name ?? index}</i>" }));
  await waitFor(() => expect([...room.container.querySelectorAll("[data-picture]")].map((one) => one.textContent)).toEqual(["project 2", "stage todo"]));
  expect(document.documentElement.hasAttribute("data-lens-pictures")).toBe(true);
  await wear(null);
  expect(document.documentElement.hasAttribute("data-lens-pictures")).toBe(false);
  expect(room.container.querySelectorAll("svg.pc-scene")).toHaveLength(1);
  expect(room.container.querySelector("[data-picture]")).toBeNull();
});

it("draws only the picture itself that a theme cannot draw", async () => {
  const room = render(<><Faults /><ProjectLandscape index={2} /><ProjectLandscape index={3} /></>);
  await wear(theme({ picture: "views/picture.tsx" }, { "views/picture.tsx": "export default ({ index }) => { if (index === 2) throw new Error('no paint left'); return <i>{index}</i>; }" }));
  await waitFor(() => expect(room.container.querySelector("[data-picture] > i")?.textContent).toBe("3"));
  expect(room.container.querySelectorAll("svg.pc-scene")).toHaveLength(1);
  expect(screen.getByRole("status", { name: "Faults" }).textContent).toBe("picture: no paint left");
});

it("draws a picture again once its file is repaired, without the place being made anew", async () => {
  const room = render(<ProjectLandscape index={2} />), at = "views/picture.tsx";
  await wear(theme({ picture: at }, { [at]: "export default () => { throw new Error('no paint left'); }" }));
  await waitFor(() => expect(room.container.querySelectorAll("svg.pc-scene")).toHaveLength(1));
  await wear(theme({ picture: at }, { [at]: "export default ({ index }) => <i>{index}</i>" }));
  await waitFor(() => expect(room.container.querySelector("[data-picture] > i")?.textContent).toBe("2"));
  expect(room.container.querySelector("svg.pc-scene")).toBeNull();
});

it("keeps an active filter available when its match leaves a shrinking list", () => {
  const entries = Array.from({ length: 9 }, (_, i) => `Agent ${i}`);
  const list = (of: string[]) => <VIEW_PARTS.Few of={of} find={name => name}>{name => <span key={name}>{name}</span>}</VIEW_PARTS.Few>;
  const view = render(list(entries));
  fireEvent.click(screen.getByRole("button", { name: "Show all 9" }));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Agent 8" } });
  expect(screen.queryAllByText(/^Agent /)).toHaveLength(1);
  view.rerender(list(entries.slice(0, 8)));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
  expect(screen.getAllByText(/^Agent /)).toHaveLength(8);
});
