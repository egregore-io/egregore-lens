// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { Folder } from "lucide-react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useWorkspaceDock, WorkspaceDock, type DockItem } from "./WorkspaceDock";

const tabs = ["Workspace", "Nexus", "Action Board", "Projects", "Review", "Jobs"]
  .map(label => ({ label, Icon: Folder, id: label.toLowerCase() }));
const sections = [
  { id: "open", label: "Open tabs", Icon: Folder },
  { id: "agents", label: "Agents", Icon: Folder, defaultHidden: true },
];
const select = vi.fn();

function Harness({ items = tabs, active = "workspace" }: { items?: DockItem[]; active?: string }) {
  const dock = useWorkspaceDock(items, sections);
  return <>
    <output>{dock.sections.map(item => item.id).join(",")}</output>
    <button onClick={dock.editSections}>Edit workspace</button>
    <WorkspaceDock tabs={dock.tabs} activeId={active}
      onSelect={select} onCustomize={dock.editTabs} />
    {dock.dialogs}
  </>;
}

const bar = () => within(screen.getByRole("toolbar", { name: "Rail tabs" }));
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.removeItem("lens.workspace-rail.v1");
  select.mockClear();
});

describe("Workspace dock", () => {
  it("keeps four icon-only positions and shows the current overflow icon in More", async () => {
    render(<Harness active="review" />);
    expect(bar().getAllByRole("button")).toHaveLength(5);
    expect(screen.getByRole("toolbar").textContent).toBe("");
    expect(bar().getByRole("button", { name: "More tabs · Review" }).getAttribute("aria-pressed")).toBe("true");
    click("More tabs · Review");
    await screen.findByRole("dialog", { name: "More tabs" });
    expect(screen.getByRole("button", { name: "Review" }).getAttribute("aria-pressed")).toBe("true");
    click("Jobs");
    expect(select).toHaveBeenCalledWith("jobs");
  });

  it("adapts to the actual rail width and arrow keys move focus without navigation", () => {
    let width = 280;
    const measures: Array<() => void> = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { measures.push(callback); }
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, 0, width, 50),
    );
    render(<Harness />);
    act(() => measures.forEach(measure => measure()));
    expect(bar().getAllByRole("button")).toHaveLength(4);
    const first = bar().getByRole("button", { name: "Workspace" });
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(bar().getByRole("button", { name: "More tabs" }));
    expect(select).not.toHaveBeenCalled();
    width = 355;
    act(() => measures.forEach(measure => measure()));
    expect(bar().getAllByRole("button")).toHaveLength(5);
  });

  it("keeps order and hidden tabs across remounts and temporary plugin removal", async () => {
    const view = render(<Harness />);
    click("More tabs");
    click("Customize tabs");
    await screen.findByRole("dialog", { name: "Customize tabs" });
    expect(screen.getByRole("button", { name: "Hide Workspace" }).hasAttribute("disabled")).toBe(true);
    click("Move up · Projects");
    click("Hide Action Board");
    click("Done");
    view.rerender(<Harness items={tabs.filter(item => item.id !== "nexus")} />);
    click("More tabs");
    click("Customize tabs");
    click("Hide Jobs");
    click("Done");
    view.unmount();

    render(<Harness />);
    expect(bar().getAllByRole("button").map(el => el.getAttribute("aria-label")))
      .toEqual(["Workspace", "Nexus", "Projects", "Review", "More tabs"]);
    click("More tabs");
    click("Customize tabs");
    click("Add Jobs");
    click("Restore defaults");
    click("Done");
    expect(bar().getByRole("button", { name: "Action Board" })).toBeTruthy();
  });

  it("allows an empty Workspace, restoring a hidden-by-default section, and resetting", () => {
    render(<Harness />);
    expect(screen.getByRole("status").textContent).toBe("open");
    click("Edit workspace");
    click("Hide Open tabs");
    expect(screen.getByRole("status").textContent).toBe("");
    click("Add Agents");
    expect(screen.getByRole("status").textContent).toBe("agents");
    click("Restore defaults");
    expect(screen.getByRole("status").textContent).toBe("open");
    click("Done");
  });
});
