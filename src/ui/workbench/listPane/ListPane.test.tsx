// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ListPane } from "./ListPane";
import { ListRow } from "./ListRow";
import { PaneList } from "./PaneList";
import { FilesStart } from "@/ui/features/explorer/list/FilesStart";
import { isPanelDragActive } from "@/ui/workbench/routing/panelDragSignals";
import { useListPane, type PaneListHandle } from "./useListPane";

let width = 340;
const observers = new Set<() => void>();
const resize = (next: number) => act(() => { width = next; for (const tell of observers) tell(); });

beforeEach(() => {
  width = 340;
  window.localStorage.clear();
  vi.stubGlobal("ResizeObserver", class {
    constructor(private readonly tell: () => void) {}
    observe() { observers.add(this.tell); }
    disconnect() { observers.delete(this.tell); }
  });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("list-pane-list")) {
      const pane = this.closest<HTMLElement>(".list-pane")!;
      return parseInt(pane.style.getPropertyValue(pane.dataset.wide === undefined ? "--pane-drawer" : "--pane-list"), 10);
    }
    return width;
  });
});
afterEach(() => {
  cleanup();
  observers.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Sites({ open = true, notes = false, active = true }: { open?: boolean; notes?: boolean; active?: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<PaneListHandle>(null);
  const [query, setQuery] = useState("");
  const [notesShown, setNotesShown] = useState(notes);
  const pane = useListPane({ name: "sites", tab: { id: "sites", label: "Sites" }, root, list, active, nothingOpen: !open });
  return (
    <div ref={root}>
      <button type="button" onClick={() => pane.show("find")}>Search</button>
      <ListPane pane={pane} listName="sites" asideName="Comments" onAsideClose={() => setNotesShown(false)}
        aside={notesShown ? <textarea aria-label="Comment" /> : null}
        bar={pane.place === "page" ? null : <button type="button" data-list-toggle="" onClick={pane.toggle}>Sites</button>}
        list={
          <PaneList handle={list} label="Sites" searchLabel="Address or search" query={query} onQuery={setQuery} onEnter={() => false}>
            <ListRow icon={null} name="Harbour" current button={{ onClick: pane.leave }} />
            <ListRow icon={null} name="Tide tables" button={{ onClick: pane.leave }} />
          </PaneList>
        }>
        <textarea aria-label="Content" />
      </ListPane>
    </div>
  );
}

const place = () => document.querySelector<HTMLElement>(".list-pane")!.dataset.list;
const button = () => screen.getByRole("button", { name: "Sites" });
const edge = (name = "Width of sites") => screen.getByRole("separator", { name });
function pointer(target: HTMLElement, type: string, clientX: number, pointerId = 1) {
  const event = new MouseEvent(type, { bubbles: true, clientX, button: 0 });
  Object.defineProperty(event, "pointerId", { value: pointerId });
  act(() => { target.dispatchEvent(event); });
}
function drag(target: HTMLElement, by: number) {
  pointer(target, "pointerdown", 0);
  pointer(target, "pointermove", by);
  pointer(target, "pointerup", by);
}

describe("a pane in two sizes", () => {
  it("is small with a drawer and large with a column, by its width alone, and keeps its content mounted", () => {
    render(<Sites />);
    const content = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Content" });
    fireEvent.change(content, { target: { value: "typed" } });
    expect(place()).toBe("shut");
    resize(711);
    expect(place()).toBe("shut");
    resize(712);
    expect(place()).toBe("beside");
    resize(711);
    expect(place()).toBe("shut");
    expect(screen.getByRole("textbox", { name: "Content" })).toBe(content);
    expect(content.value).toBe("typed");
  });

  it("shuts the drawer by choosing, Escape, its button and a press beside it, and gives the focus back", () => {
    render(<Sites />);
    for (const shut of [
      () => fireEvent.click(screen.getByRole("button", { name: "Harbour" })),
      () => fireEvent.keyDown(screen.getByRole("region", { name: "Sites" }), { key: "Escape" }),
      () => fireEvent.click(button()),
      () => fireEvent.click(screen.getByRole("button", { name: "Dismiss sites" })),
    ]) {
      fireEvent.click(button());
      expect(place()).toBe("drawer");
      expect(document.activeElement).toBe(screen.getByRole("region", { name: "Sites" }));
      shut();
      expect(place()).toBe("shut");
      expect(document.activeElement).toBe(button());
    }
  });

  it("shuts a drawer, but neither column nor page, when work goes on in another pane", () => {
    const view = render(<Sites />);
    fireEvent.click(button());
    view.rerender(<Sites active={false} />);
    expect(place()).toBe("shut");
    resize(900);
    expect(place()).toBe("beside");
    view.rerender(<Sites active={false} open={false} />);
    resize(340);
    expect(place()).toBe("page");
  });

  it("keeps the column when something is chosen, and folds it away with the button until it is asked for", () => {
    width = 900;
    const view = render(<Sites />);
    fireEvent.click(screen.getByRole("button", { name: "Harbour" }));
    expect(place()).toBe("beside");
    fireEvent.click(button());
    expect(place()).toBe("shut");
    view.unmount();
    render(<Sites />);
    expect(place()).toBe("shut");
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(place()).toBe("beside");
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Address or search" }));
  });

  it("is the list itself with nothing open and little room", () => {
    render(<Sites open={false} />);
    expect(place()).toBe("page");
    expect(screen.queryByRole("separator")).toBeNull();
    resize(900);
    expect(place()).toBe("beside");
  });

  it("remembers the widths of column and drawer apart, within what the content needs", () => {
    width = 900;
    const view = render(<Sites />);
    const shown = (name: string) => document.querySelector<HTMLElement>(".list-pane")!.style.getPropertyValue(name);
    drag(edge(), 60);
    expect(shown("--pane-list")).toBe("312px");
    drag(edge(), 900);
    expect(shown("--pane-list")).toBe("600px");
    drag(edge(), -470);
    expect(shown("--pane-list")).toBe("180px");
    resize(400);
    fireEvent.click(button());
    drag(edge(), 40);
    expect(shown("--pane-drawer")).toBe("344px");
    view.unmount();
    render(<Sites />);
    expect([shown("--pane-list"), shown("--pane-drawer")]).toEqual(["180px", "344px"]);
    fireEvent.click(button());
    fireEvent.doubleClick(edge());
    expect(shown("--pane-drawer")).toBe("304px");
    fireEvent.keyDown(edge(), { key: "ArrowLeft" });
    expect(shown("--pane-drawer")).toBe("284px");
  });

  it("goes away when it is pushed together and comes back at the width it had", () => {
    width = 900;
    render(<Sites />);
    drag(edge(), -200);
    expect(place()).toBe("shut");
    fireEvent.click(button());
    expect(place()).toBe("beside");
    expect(document.querySelector<HTMLElement>(".list-pane")!.style.getPropertyValue("--pane-list")).toBe("252px");
  });

  it("holds an aside that Escape shuts only where it lies over the content", () => {
    render(<Sites notes />);
    const comment = screen.getByRole("textbox", { name: "Comment" });
    resize(1000);
    fireEvent.keyDown(comment, { key: "Escape" });
    expect(screen.getByRole("textbox", { name: "Comment" })).toBe(comment);
    resize(340);
    fireEvent.keyDown(comment, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "Comment" })).toBeNull();
  });

  it("lays the aside over the content where list and aside would leave it too narrow", () => {
    render(<Sites notes />);
    const aside = () => document.querySelector<HTMLElement>(".list-pane")!.dataset.aside;
    resize(971);
    expect([place(), aside()]).toEqual(["beside", "drawer"]);
    resize(972);
    expect([place(), aside()]).toEqual(["beside", "beside"]);
    // Without the list there is room for the aside again.
    resize(830);
    expect(aside()).toBe("drawer");
    fireEvent.click(button());
    expect(aside()).toBe("beside");
    fireEvent.click(button());
    const note = screen.getByRole("textbox", { name: "Comment" });
    fireEvent.change(note, { target: { value: "half written" } });
    resize(1200);
    expect(screen.getByRole("textbox", { name: "Comment" })).toBe(note);
    resize(830);
    fireEvent.keyDown(note, { key: "Escape" });
    expect(aside()).toBeUndefined();
    expect(place()).toBe("beside");
  });

  it("ends a pull whose border goes away under it, and keeps the width it had", () => {
    render(<Sites notes />);
    const root = document.querySelector<HTMLElement>(".list-pane")!;
    resize(1300);
    pointer(edge(), "pointerdown", 0);
    pointer(edge(), "pointermove", 60);
    expect(isPanelDragActive()).toBe(true);
    const gone = edge();
    resize(600);
    expect(place()).toBe("shut");
    expect(isPanelDragActive()).toBe(false);
    expect(root.style.getPropertyValue("--pane-list")).toBe("252px");
    pointer(gone, "pointermove", 90);
    expect(root.style.getPropertyValue("--pane-list")).toBe("252px");

    pointer(edge("Width of comments"), "pointerdown", 0);
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Comment" }), { key: "Escape" });
    expect(isPanelDragActive()).toBe(false);
  });

  it("follows one pointer at a time", () => {
    render(<Sites />);
    resize(1300);
    pointer(edge(), "pointerdown", 0);
    pointer(edge(), "pointerdown", 0, 2);
    pointer(edge(), "pointermove", 40);
    pointer(edge(), "pointerup", 40);
    expect(isPanelDragActive()).toBe(false);
  });

  it("walks the rows with the arrow keys", () => {
    width = 900;
    render(<Sites />);
    const search = screen.getByRole("textbox", { name: "Address or search" });
    search.focus();
    for (const name of ["Harbour", "Tide tables"]) {
      fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
      expect(document.activeElement).toBe(screen.getByRole("button", { name }));
    }
  });

  it("leaves composing keys to the input method and supports Home/End across list rows", () => {
    width = 900;
    render(<Sites />);
    const search = screen.getByRole<HTMLInputElement>("textbox", { name: "Address or search" });
    search.focus();
    fireEvent.change(search, { target: { value: "harb" } });
    for (const composing of [{ isComposing: true }, { keyCode: 229 }]) {
      fireEvent.keyDown(search, { key: "ArrowDown", ...composing });
      expect(document.activeElement).toBe(search);
      fireEvent.keyDown(search, { key: "Escape", ...composing });
      expect(search.value).toBe("harb");
    }
    fireEvent.keyDown(search, { key: "End" });
    expect(document.activeElement).toBe(search);

    fireEvent.keyDown(search, { key: "ArrowDown" });
    const first = screen.getByRole("button", { name: "Harbour" });
    const last = screen.getByRole("button", { name: "Tide tables" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "End" });
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(last, { key: "Home" });
    expect(document.activeElement).toBe(first);
  });

  it("marks FilesStart load problems as alerts", () => {
    render(<FilesStart onOpenPath={vi.fn()} onFind={vi.fn()} problem="Could not read folder" />);
    expect(screen.getByRole("alert").textContent).toBe("Could not read folder");
  });
});
