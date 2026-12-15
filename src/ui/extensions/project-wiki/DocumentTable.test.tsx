// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DocumentTable, DocumentTableScope } from "./DocumentTable";

const memory = vi.hoisted(() => new Map<string, unknown>());
vi.mock("@/ui/extensions/host", () => ({
  createExtensionStorage: () => ({
    readJson: (key: string) => memory.get(key),
    writeJson: (key: string, value: unknown) => memory.set(key, value),
    remove: (key: string) => memory.delete(key),
  }),
}));

afterEach(() => { cleanup(); memory.clear(); });

function example(page = "p1", blockKey = "b1") {
  return <DocumentTableScope.Provider value={{documentKey: page, tableKey: blockKey}}>
    <DocumentTable aria-label="Identity and session fields" data-source-table-start="5" node={{}}>
      <thead><tr><th><em>Field</em></th><th>Lifetime</th><th>Effect</th></tr></thead>
      <tbody><tr><td>Identity</td><td>Permanent</td><td>Same author</td></tr></tbody>
    </DocumentTable>
  </DocumentTableScope.Provider>;
}

function grip() { return screen.getByRole("separator", { name: "Resize Field" }); }
function width() { return screen.getByRole("table").querySelector("col")!.style.width; }

it("preserves formatted Markdown, source attributes and alignment while changing only presentation", () => {
  render(example());
  const table = screen.getByRole("table");
  const text = table.textContent;
  expect(table.getAttribute("data-source-table-start")).toBe("5");
  expect(table.hasAttribute("node")).toBe(false);
  expect(table.querySelector("em")?.textContent).toBe("Field");
  expect(screen.getAllByRole("separator")).toHaveLength(3);
  fireEvent.keyDown(grip(), {key: "ArrowRight"});
  expect(width()).toBe("220px");
  fireEvent.keyDown(grip(), {key: "Home"});
  fireEvent.keyDown(grip(), {key: "ArrowLeft"});
  expect(width()).toBe("115px");
  fireEvent.keyDown(grip(), {key: "End"});
  fireEvent.keyDown(grip(), {key: "ArrowRight"});
  expect(width()).toBe("900px");
  expect(table.textContent).toBe(text);
});

it("resizes by pointer, ignores unrelated fingers and persists only the completed gesture", () => {
  render(example());
  const handle = grip();
  handle.setPointerCapture = vi.fn();
  const point = (type: string, x: number, pointerId = 5) =>
    fireEvent(handle, Object.assign(new MouseEvent(type, {bubbles:true, clientX:x}), {pointerId}));
  point("pointerdown", 150);
  point("pointermove", 280, 6);
  expect(width()).toBe("200px");
  point("pointermove", 230);
  expect(width()).toBe("280px");
  expect(memory.size).toBe(0);
  point("pointerup", 225);
  expect(width()).toBe("275px");
  expect(memory.size).toBe(1);
  point("pointerdown", 100);
  point("pointermove", 200);
  point("lostpointercapture", 200);
  expect(width()).toBe("275px");
});

it("keeps preferences separate across documents and blocks and restores defaults on Reset", () => {
  const {rerender} = render(example());
  fireEvent.keyDown(grip(), {key:"ArrowRight"});
  rerender(example("p2"));
  expect(width()).toBe("200px");
  rerender(example("p1", "b2"));
  expect(width()).toBe("200px");
  rerender(example());
  expect(width()).toBe("220px");
  fireEvent.click(screen.getByRole("button", {name:"Reset"}));
  expect(width()).toBe("200px");
  expect(memory.size).toBe(0);
});

it("shows one accessible table while expanded and carries widths back after dismissal", () => {
  render(example());
  fireEvent.click(screen.getByRole("button",{name:"Expand"}));
  const modal = screen.getByRole("dialog",{name:"Identity and session fields"});
  expect(screen.getAllByRole("table")).toHaveLength(1);
  fireEvent.keyDown(grip(), {key:"ArrowLeft"});
  fireEvent.click(within(modal).getByRole("button",{name:"Close table"}));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(width()).toBe("180px");
});

it("stacks rows on split-pane resize, retains Markdown and restores user widths", () => {
  let resize!: (width: number) => void;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: (sizes: unknown[]) => void) {
      resize = width => callback([{ contentRect: { width } }]);
    }
    observe() {}
    disconnect() {}
  });
  try {
    render(example());
    const region = screen.getByRole("region", { name: "Identity and session fields data" });
    const table = screen.getByRole("table");
    const text = table.textContent;
    fireEvent.keyDown(grip(), {key: "ArrowRight"});
    act(() => resize(320));
    expect(region.dataset.stacked).toBe("true");
    expect(table.querySelectorAll("td")[1].dataset.field).toBe("Lifetime");
    expect(table.textContent).toBe(text);
    expect(screen.queryByRole("separator")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    expect(region.dataset.stacked).toBe("false");
    expect(width()).toBe("220px");
    fireEvent.click(screen.getByRole("button", { name: "Stack rows" }));
    act(() => resize(800));
    expect(region.dataset.stacked).toBe("false");
    expect(width()).toBe("220px");
  } finally {
    vi.unstubAllGlobals();
  }
});
