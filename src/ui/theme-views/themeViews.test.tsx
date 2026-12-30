// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import PeekCard from "@/ui/features/references/chips/peekCards";
import { resetReferenceDataForTests } from "@/ui/features/references/chips/referenceData";
import { ThemeViewsRow } from "@/ui/features/app-pages/settings/ThemeViewsRow";
import asLensDrawsIt from "./as-lens-draws-it/peek-ticket.mdx?raw";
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

it("draws the peek of a ticket from an MDX file exactly as Lens draws it", async () => {
  peek();
  await screen.findByText("Paint the boat");
  await act(async () => { await new Promise((done) => setTimeout(done, 50)); });
  const byLens = drawn();
  await wear(theme({ "peek.ticket": "views/peek.mdx" }, { "views/peek.mdx": asLensDrawsIt }));
  await waitFor(() => expect(drawn()).toEqual(byLens));
  expect(byLens.join("")).toContain("second coat");
});

it("lets a theme draw it in its own way, with parts of its own, and does the same", async () => {
  await wear(theme({ "peek.ticket": "views/peek.mdx" }, {
    "views/peek.mdx": 'import Boat from "./parts/boat.mdx"\n\n# {props.ticket.title}\n\n<Boat name="Tilda" />\n\n<button onClick={props.open}>Go aboard</button>',
    "views/parts/boat.mdx": "<figure>{props.name} <StageLabel /></figure>",
  }));
  peek();
  expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("Paint the boat");
  expect(document.querySelector("figure")?.textContent).toMatch(/^Tilda.+/);
  fireEvent.click(screen.getByRole("button", { name: "Go aboard" }));
  expect(openMain).toHaveBeenCalledOnce();
});

it("lets a component of the theme remember something, and hold parts of Lens", async () => {
  await wear(theme({ "peek.ticket": "peek.mdx" }, {
    "peek.mdx": 'import Fold from "./fold.mdx"\n\n<Fold title="More"><StageLabel /></Fold>',
    "fold.mdx": 'import { useState as state } from "react"\n\nexport const Inner = ({ title, children }) => {\n  const [open, set] = state(false)\n  return <section><button onClick={() => set(!open)}>{title}</button>{open && children}</section>\n}\n\n<Inner {...props} />',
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
  const runtime = theme({ "peek.ticket": "peek.mdx" }, { "peek.mdx": 'import Boat from "./boat.mdx"\n\n<Boat />', "boat.mdx": "A boat" }, { folder: "/srv/themes/harbour" });
  await act(() => loadThemeViews(runtime, "harbour", changed));
  await act(() => loadThemeViews(runtime, "harbour", changed));
  expect(told.size).toBe(4);
  expect([...new Set(watched)].sort()).toEqual(["boat.mdx", "manifest.json", "peek.mdx", "theme.css"].map((file) => `/srv/themes/harbour/${file}`));
  told.forEach((tell) => tell({ path: "/srv/themes/harbour/boat.mdx" }));
  expect(changed).toHaveBeenCalledOnce();
  await wear(null);
  expect(told.size).toBe(0);
  vi.unstubAllGlobals();
});

it("draws the place itself when a view breaks, and says what is wrong", async () => {
  await wear(theme({ "peek.ticket": "views/peek.mdx" }, { "views/peek.mdx": "{props.nothing.here}" }));
  render(<Faults />); peek();
  expect(await screen.findByText("Paint the boat")).toBeTruthy();
  expect(screen.getByRole("status", { name: "Faults" }).textContent).toMatch(/^peek\.ticket: /);
});

it.each([
  ["a file that is no MDX", "<div", /views\/peek\.mdx/],
  ["code from elsewhere", 'import x from "https://example.org/x.js"', /A theme can import React and parts of its own/],
  ["a part outside of the theme", 'import X from "../../x.mdx"', /outside of the theme/],
  ["a file that is not there", 'import X from "./x.mdx"', /views\/x\.mdx is not there/],
  ["a part that imports itself", 'import Peek from "./peek.mdx"', /round in a circle/],
])("refuses %s", async (_, source, why) => {
  await wear(theme({ "peek.ticket": "views/peek.mdx" }, { "views/peek.mdx": source }));
  render(<Faults />);
  expect(screen.getByRole("status", { name: "Faults" }).textContent).toMatch(why);
});

it("reads nothing of a theme that nobody has allowed, and asks for exactly this installation", async () => {
  const foreign = theme({ "peek.ticket": "views/peek.mdx" }, { "views/peek.mdx": "# Mine" }, { allowed: false });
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
  const runtime = theme({ "peek.ticket": "peek.mdx" }, { "peek.mdx": 'import Boat from "./boat.mdx"\n\nexport const first = globalThis.ran("peek")\n\n<Boat />', "boat.mdx": 'export const second = globalThis.ran("boat")' });
  let go!: () => void; const held = new Promise<void>((done) => { go = done; });
  const { list, readThemeView } = runtime, listed = list.getMockImplementation()!, read = readThemeView.getMockImplementation()!;
  if (when.includes("list")) list.mockImplementation(async () => { await held; return listed(); });
  else readThemeView.mockImplementation(async (...args) => { if (args[1] === (when.includes("part") ? "boat.mdx" : "peek.mdx")) await held; return read(...args); });
  const loading = loadThemeViews(runtime, "harbour");
  // The read that is held has really started.
  await waitFor(() => expect(when.includes("list") ? list : readThemeView).toHaveBeenCalledTimes(when.includes("part") ? 2 : 1));
  const [reads, runs] = [readThemeView.mock.calls.length, ran.mock.calls.length];
  act(() => wearTheme("another"));
  go(); await loading;
  expect(ran).toHaveBeenCalledTimes(runs);
  expect(readThemeView).toHaveBeenCalledTimes(reads);
  expect(runs).toBe(when.includes("part") ? 1 : 0);
  render(<Faults />);
  expect(screen.getByRole("status", { name: "Faults" }).textContent).toBe("");
  vi.unstubAllGlobals();
});

it("keeps the view on the screen while the same theme is read again, and drops it at once for another", async () => {
  const runtime = theme({ "peek.ticket": "peek.mdx" }, { "peek.mdx": "# Mine" });
  await wear(runtime); peek();
  expect(await screen.findByText("Mine")).toBeTruthy();
  act(() => wearTheme("harbour"));
  expect(screen.getByText("Mine")).toBeTruthy();
  act(() => wearTheme("another"));
  expect(screen.queryByText("Mine")).toBeNull();
  expect(screen.getByText("Paint the boat")).toBeTruthy();
});

it("takes what a theme leaves out from the one it builds on, and names a place that does not exist", async () => {
  const runtime = theme({ "peek.ticket": "peek.mdx" }, { "peek.mdx": "# From below" });
  const below = (await runtime.list()).themes[0]!;
  runtime.list.mockResolvedValue({ themes: [{ ...below, id: "own", name: "Own", installation: "second", builds_on: "harbour", views: { cellar: "x.mdx" } } as never, below], snippets: [], root: "" });
  await act(() => loadThemeViews(runtime, "own"));
  render(<Faults />); peek();
  expect(await screen.findByText("From below")).toBeTruthy();
  expect(runtime.readThemeView).toHaveBeenCalledWith("harbour", "peek.mdx", "first");
  expect(screen.getByRole("status", { name: "Faults" }).textContent).toBe("Own: Lens has no place called cellar.");
});
