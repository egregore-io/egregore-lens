// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useEffect } from "react";
import { FileText } from "lucide-react";
import type { ExtensionRailRenderProps } from "@/ports";
import { useWorkspaceArrangement, WorkspaceGroup } from "@/plugin/workspaceArrangement";
import { useToasts, dismissToast } from "@/stores/toasts";
import { LeftRail, type LeftRailProps, type WindowHalf } from "./LeftRail";
import { countPress, getLeftRail, PAGE, resetLeftRailForTests, setPages } from "./leftRailPreferences";
import type { RailPage } from "./railPages";
import type { ChatsEntry } from "./WorkspaceHalf";

vi.mock("@/plugin/workspaceTicketsDoor", () => ({ WorkspaceTicketsSlot: () => <button>Answer the drawing</button> }));

const people = Array.from({ length: 30 }, (_, i) => `agent ${i + 1}`);
let mounts = 0;
/** A stand-in for the plugin that knows who one talks to. */
function Chats({ activePane }: ExtensionRailRenderProps) {
  const arrangement = useWorkspaceArrangement()!;
  useEffect(() => { mounts += 1; }, []);
  const group = (id: string, title: string, all: string[], first: number) => {
    const found = all.filter((name) => name.includes(arrangement.query));
    const shown = found.slice(0, arrangement.room(id, found.length, first));
    return arrangement.shows(id) && found.length ? (
      <WorkspaceGroup id={id} title={title} total={found.length} shown={shown.length} word={id === "pinned" ? "pinned" : undefined}>
        {shown.map((name) => <button key={name} className="nx-sess-row" aria-current={activePane?.params?.activeTarget === name ? "page" : undefined}>{name}</button>)}
      </WorkspaceGroup>
    ) : null;
  };
  return activePane?.params?.workspaceSection === "channels" ? group("channels", "Channels", ["#global", "#team"], 8)
    : <>{group("pinned", "Pinned", people.slice(0, 12), 8)}{group("rest", "Everybody else", people.slice(12), 10)}</>;
}
const chats = { extension: { id: "talk", name: "Talk" }, rail: { id: "people", label: "People", surfaceId: "talk", Render: Chats } } as unknown as ChatsEntry;

const opened = vi.fn();
const page = (id: string, label: string, more: Partial<RailPage> = {}): RailPage => ({ id, label, Icon: FileText, current: false, open: () => opened(label), ...more });
const five = [page(PAGE.agents, "Agents", { count: 29 }), page(PAGE.jobs, "Jobs", { count: 23 }), page(PAGE.board, "Action Board", { count: 191 }), page(PAGE.projects, "Projects"), page(PAGE.files, "Files")];
const behind = [page(PAGE.browser, "Browser"), page(PAGE.plugins, "Plugins"), page(PAGE.libraries, "Libraries")];
const board: WindowHalf = { id: "board", label: "Action Board", Icon: FileText, content: <button>Inbox</button> };
const files: WindowHalf = { id: "files", label: "Files", Icon: FileText, content: <button>notes.md</button> };

function Notices() {
  return <>{useToasts().map((entry) => <p key={entry.id}>{entry.message}<button onClick={() => { entry.onAction?.(); dismissToast(entry.id); }}>{entry.actionLabel}</button></p>)}</>;
}
function draw(props: Partial<LeftRailProps> = {}) {
  const all: LeftRailProps = {
    folded: false, toggle: vi.fn(), search: vi.fn(), newSession: { active: false, open: vi.fn() }, settings: { active: false, open: vi.fn() },
    windowId: "chat", half: null, pages: [...five, ...behind], limits: <p>Codex 8%</p>, ...props,
    workspace: {
      chats, conversation: JSON.stringify({ activeTarget: "agent 2" }), agents: 30, tasks: true, blocks: [], projects: Array.from({ length: 9 }, (_, i) => ({ id: `p${i}`, name: `project ${i}` })),
      activeProjectId: null, projectsLoading: false, openProject: vi.fn(), createProject: vi.fn(), ...props.workspace,
    },
  };
  return all;
}
const show = (props?: Partial<LeftRailProps>): { again(next?: Partial<LeftRailProps>): void } => {
  const view = render(<><LeftRail {...draw(props)} /><Notices /></>);
  return { again: (next) => view.rerender(<><LeftRail {...draw(next)} /><Notices /></>) };
};
const press = (name: string | RegExp, within_: ReturnType<typeof within> | typeof screen = screen) => fireEvent.click(within_.getByRole("button", { name }));
const half = (which: "workspace" | "window") => document.querySelector<HTMLElement>(`[data-half="${which}"]`);
const groups = () => [...document.querySelectorAll(".lens-lr-fold > span")].map((title) => title.textContent);
const icons = () => [...document.querySelectorAll(".lens-lr-icons button")].map((button) => button.getAttribute("aria-label"));

beforeEach(() => { localStorage.clear(); resetLeftRailForTests(); mounts = 0; });
afterEach(() => { cleanup(); opened.mockClear(); });

describe("the order from top to bottom", () => {
  it("is Lens and Search, New session, the switch, the list, the pages, the accounts, Settings", () => {
    show({ half: board, windowId: "board" });
    const rail = screen.getByTestId("merged-rail");
    const order = [".lens-lr-top", ".lens-lr-new", ".lens-lr-two", ".lens-lr-deck", ".lens-lr-drawer", ".lens-lr-foot"].map((part) => [...rail.children].indexOf(rail.querySelector(part)!));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order).not.toContain(-1);
    expect([...rail.querySelector(".lens-lr-foot")!.children].map((child) => child.textContent)).toEqual(["Codex 8%", "Settings"]);
  });
});

describe("the Workspace", () => {
  it("holds everybody, the channels and the projects, in this order", () => {
    show();
    expect(groups()).toEqual(["Pinned", "Everybody else", "Channels", "Projects"]);
    expect(screen.queryByText("Chats")).toBeNull();
  });
  it("is chosen with Edit, and what is chosen is kept", () => {
    show();
    press("Edit");
    fireEvent.click(screen.getByRole("switch", { name: "Channels" }));
    fireEvent.click(screen.getByRole("switch", { name: "My tasks" }));
    press("Done");
    expect(groups()).toEqual(["Pinned", "Everybody else", "Projects", "My tasks"]);
    expect(getLeftRail().sections).toEqual({ channels: false, tickets: true });
  });
  it("is not drawn anew when another window opens", () => {
    const view = show();
    expect(mounts).toBe(2);
    view.again({ half: board, windowId: "board" });
    view.again({ half: files, windowId: "files" });
    expect(mounts).toBe(2);
  });
});

describe("the half of the open window", () => {
  it("carries its name, and a chat has none", () => {
    const view = show();
    expect(half("window")).toBeNull();
    expect(document.querySelector(".lens-lr-two")!.hasAttribute("data-alone")).toBe(true);
    view.again({ half: board, windowId: "board" });
    expect(within(document.querySelector<HTMLElement>(".lens-lr-two")!).getByRole("button", { name: "Action Board" }).getAttribute("aria-pressed")).toBe("true");
    expect(half("window")!.textContent).toBe("Inbox");
  });
  it("comes with every window; the Workspace is one press away and comes back as it was left", () => {
    const view = show({ half: board, windowId: "board" });
    const own = half("workspace")!;
    own.scrollTop = 140;
    fireEvent.click(within(own).getByRole("button", { name: "Channels" }));
    fireEvent.change(within(own).getByRole("textbox"), { target: { value: "agent 3" } });
    expect(own.hasAttribute("data-shown")).toBe(false);
    press("Workspace");
    expect(own.hasAttribute("data-shown")).toBe(true);
    expect(own.closest<HTMLElement>(".lens-lr-side")!.inert).toBe(false);
    view.again({ half: files, windowId: "files" });
    expect(half("window")!.hasAttribute("data-shown")).toBe(true);
    expect(half("window")!.textContent).toBe("notes.md");
    press("Workspace");
    expect(half("workspace")).toBe(own);
    expect(within(own).getByRole<HTMLInputElement>("textbox").value).toBe("agent 3");
    fireEvent.change(within(own).getByRole("textbox"), { target: { value: "" } });
    expect(within(own).queryByText("#global")).toBeNull();
  });
  it("is left out where a window has no list: the Workspace stands there", () => {
    show({ half: null, windowId: "browser", pages: [...five, { ...behind[0], current: true }] });
    expect(half("workspace")!.hasAttribute("data-shown")).toBe(true);
  });
  it("comes back when the page that is open is pressed again", () => {
    show({ half: board, windowId: "board", pages: five.map((entry) => (entry.label === "Action Board" ? { ...entry, current: true } : entry)) });
    press("Workspace");
    fireEvent.click(document.querySelector('.lens-lr-icon[aria-label="Action Board"]')!);
    expect(half("window")!.hasAttribute("data-shown")).toBe(true);
    expect(getLeftRail().opened).toEqual({});
  });
});

describe("the drawer of the pages", () => {
  it("opens with a press, shows names with counts, and stays as it was left", () => {
    const view = show();
    expect(icons()).toEqual(["Agents", "Jobs", "Action Board", "Projects", "Files", "All pages"]);
    expect(document.querySelector(".lens-lr-names")).toBeNull();
    press("Show the names of the pages");
    expect([...document.querySelectorAll(".lens-lr-names .lens-lr-row")].map((row) => row.textContent)).toEqual(["Agents29", "Jobs23", "Action Board191", "Projects", "Files", "More3"]);
    view.again({ half: board, windowId: "board" });
    expect(document.querySelector(".lens-lr-names")).not.toBeNull();
    expect(getLeftRail().drawerOpen).toBe(true);
    press("Show icons only");
    expect(document.querySelector(".lens-lr-names")).toBeNull();
  });
  it("is one button and nothing to pull", () => {
    show();
    expect(screen.getByRole("button", { name: "Show the names of the pages" }).getAttribute("draggable")).toBeNull();
  });
  it("counts presses by hand on a page that is not open", () => {
    show();
    fireEvent.click(document.querySelector('.lens-lr-icon[aria-label="Jobs"]')!);
    expect(opened).toHaveBeenCalledWith("Jobs");
    expect(Object.keys(getLeftRail().opened)).toEqual([PAGE.jobs]);
  });
});

describe("more pages than have a place", () => {
  const often = () => { for (let i = 0; i < 9; i += 1) countPress(PAGE.browser); countPress(PAGE.jobs); for (const id of [PAGE.agents, PAGE.board, PAGE.projects, PAGE.files]) for (let i = 0; i < 3; i += 1) countPress(id); };
  it("never puts a page there by itself, and never more than eight", () => {
    setPages([...five, ...behind].map((entry) => entry.id));
    show({ pages: [...five, ...behind, page("extra", "Extra")] });
    expect(icons()).toHaveLength(9);
    press("All pages");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Put Extra into the rail" }).disabled).toBe(true);
  });
  it("holds thirty-nine pages: five in the rail, the others found by name", () => {
    show({ pages: [...five, ...behind, ...Array.from({ length: 31 }, (_, i) => page(`plugin ${i}`, `Plugin page ${i}`))] });
    press("Show the names of the pages");
    expect(document.querySelector(".lens-lr-more")!.textContent).toBe("More34");
    press("All pages");
    expect(document.querySelectorAll(".lens-lr-choice")).toHaveLength(39);
    fireEvent.change(screen.getByRole("textbox", { name: "Find a page" }), { target: { value: "page 30" } });
    expect(document.querySelectorAll(".lens-lr-choice")).toHaveLength(1);
  });
  it("shows an open page from behind More in its place, and says when something there waits", () => {
    const view = show({ pages: [...five, { ...behind[0], waiting: true }, ...behind.slice(1)] });
    expect(document.querySelector(".lens-lr-icons > button:last-child .lens-lr-unseen")).not.toBeNull();
    view.again({ pages: [...five, behind[0], { ...behind[1], current: true }], windowId: "plugins" });
    expect(icons().at(-1)).toBe("Plugins");
  });
  it("suggests one swap, does it at a press, and takes it back", () => {
    often();
    show();
    press("All pages");
    expect(document.querySelector(".lens-lr-tip")!.textContent).toContain("You opened Browser 9 times in 30 days, and Jobs once.");
    expect(getLeftRail().pages).toContain(PAGE.jobs);
    press("Swap them");
    expect(getLeftRail().pages[1]).toBe(PAGE.browser);
    press("Undo");
    expect(getLeftRail().pages[1]).toBe(PAGE.jobs);
    press("Not now");
    expect(document.querySelector(".lens-lr-tip")).toBeNull();
  });
  it("arranges by use, puts pages in and out, and finds them by name", () => {
    often();
    show();
    press("All pages");
    press("Put Libraries into the rail");
    press("Take Files out of the rail");
    expect(getLeftRail().pages).toEqual([PAGE.agents, PAGE.jobs, PAGE.board, PAGE.projects, PAGE.libraries]);
    press("Arrange by use");
    expect(getLeftRail().pages[0]).toBe(PAGE.browser);
    fireEvent.change(screen.getByRole("textbox", { name: "Find a page" }), { target: { value: "plug" } });
    expect([...document.querySelectorAll(".lens-lr-choice .lens-lr-row > span")].map((name) => name.textContent)).toEqual(["Plugins"]);
  });
  it("lets a page be dragged to its place", () => {
    show();
    const data = new Map<string, string>();
    const dataTransfer = { setData: (type: string, value: string) => data.set(type, value), getData: (type: string) => data.get(type) ?? "", get types() { return [...data.keys()]; }, effectAllowed: "", dropEffect: "" };
    const [from, onto] = ["Files", "Agents"].map((name) => document.querySelector(`.lens-lr-icon[aria-label="${name}"]`)!);
    fireEvent.dragStart(from, { dataTransfer });
    fireEvent.dragOver(onto, { dataTransfer });
    expect(onto.hasAttribute("data-into")).toBe(true);
    fireEvent.drop(onto, { dataTransfer });
    expect(getLeftRail().pages.slice(0, 2)).toEqual([PAGE.files, PAGE.agents]);
  });
});

describe("many agents and projects", () => {
  it("are capped with the number that is left, and come at a press", () => {
    show();
    press("4 more pinned");
    expect(screen.getByText("agent 12")).toBeTruthy();
    press("Show fewer");
    expect(screen.queryByText("agent 12")).toBeNull();
    expect(screen.getByRole("button", { name: "8 more" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "3 more" })).toBeTruthy();
  });
  it("have a search from twenty agents on, over everything that stands there", () => {
    const view = show({ workspace: { ...draw().workspace, agents: 19 } });
    expect(screen.queryByRole("textbox")).toBeNull();
    view.again();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "project 8" } });
    expect(half("workspace")!.textContent).toContain("project 8");
    expect(half("workspace")!.textContent).not.toContain("agent 1");
  });
});

describe("folded to one column", () => {
  it("keeps the faces on top and the pages at the foot, and opens for More", () => {
    const toggle = vi.fn();
    show({ folded: true, toggle, half: board, windowId: "board" });
    expect(screen.getByTestId("rail-spine")).toBeTruthy();
    expect(half("window")).toBeNull();
    expect(screen.queryByText("Codex 8%")).toBeNull();
    expect(screen.getByText("agent 1")).toBeTruthy();
    expect(icons()).toHaveLength(6);
    act(() => press("All pages"));
    expect(toggle).toHaveBeenCalled();
  });
});
