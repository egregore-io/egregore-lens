// @vitest-environment jsdom
/** The frame's shortcuts come from the same action list as its buttons and menus. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import type { LayoutPort } from "@/ports";
import { createDefaultLayout, createIdFactory, openSurface, restoreRegion, focusSurface } from "@/ui/workbench/protocol";
import { frameActionForKey, runSurfaceFrameAction, useSurfaceFrameHotkeys } from "../useSurfaceFrameHotkeys";
import { RailRegion } from "../../layout/RailRegion";
import { buildRailContract, createUnavailableCapabilities } from "../../contracts";
import { ContextExplorerTabBar } from "@/ui/features/context-explorer/ContextExplorerSurface/tabs";
import { paneTabShortcutTarget, paneTabStripShortcuts } from "@/ui/design/patterns/navigation/tabShortcuts";

afterEach(cleanup);

const key = (k: string, extra: Partial<KeyboardEvent> = {}) => ({
  key: k,
  code: k === "\\" || k === "|" ? "Backslash" : `Key${k.toUpperCase()}`,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
  ...extra,
});

describe("frameActionForKey", () => {
  it("maps the proposed keys", () => {
    expect(frameActionForKey(key("\\", { ctrlKey: true }), false)).toBe("split-right");
    expect(frameActionForKey(key("|", { ctrlKey: true, shiftKey: true }), false)).toBe("split-down");
    expect(frameActionForKey(key("w", { ctrlKey: true }), false)).toBe("close");
    expect(frameActionForKey(key("k", { ctrlKey: true }), false)).toBe("arm-chord");
    expect(frameActionForKey(key("m", { ctrlKey: true }), true)).toBe("expand");
    expect(frameActionForKey(key("t", { ctrlKey: true }), true)).toBe("move-to-main");
    expect(frameActionForKey(key("f", { ctrlKey: true }), true)).toBe("pop-out");
    expect(frameActionForKey(key("o", { ctrlKey: true }), true)).toBeNull();
    expect(frameActionForKey(key("l", { ctrlKey: true }), true)).toBe("copy-link");
  });

  it("chord keys do nothing without Ctrl+K first", () => {
    expect(frameActionForKey(key("t"), false)).toBeNull();
    expect(frameActionForKey(key("m", { ctrlKey: true }), false)).toBeNull();
  });
});

function railPort() {
  const ids = createIdFactory();
  let state = createDefaultLayout(ids);
  state = openSurface(state, { kind: "files", title: "Files", regionAffinity: "right", placement: "tab" }, ids).state;
  state = restoreRegion(state, "right", ids);
  state = focusSurface(state, state.regions.right.activeSurfaceId!);
  return {
    state,
    maximizeSurface: vi.fn(),
    restoreMaximizedSurface: vi.fn(),
    moveSurface: vi.fn(),
    closeSurface: vi.fn(),
    splitSurface: vi.fn(() => ""),
    floatSurface: vi.fn(),
    closeFloatingSurface: vi.fn(),
    dockFloatingSurface: vi.fn(),
  } as unknown as LayoutPort;
}

describe("runSurfaceFrameAction", () => {
  it("runs the action on the active surface through the frame's list", () => {
    const port = railPort();
    expect(runSurfaceFrameAction(port, "move-to-main")).toBe(true);
    expect(port.moveSurface).toHaveBeenCalledWith(port.state.activeSurfaceId, "main");
    expect(runSurfaceFrameAction(port, "expand")).toBe(true);
    expect(port.maximizeSurface).toHaveBeenCalled();
  });

  it("honors the locked main frame when its header seat is focused above an active rail pane", () => {
    const port = railPort();
    function Host() {
      useSurfaceFrameHotkeys(port);
      return <header data-frame-shortcut-owner={port.state.regions.main.activeSurfaceId}><button>More for main</button></header>;
    }
    const more = render(<Host />).getByRole("button");
    more.focus();
    fireEvent.keyDown(more, { key: "w", ctrlKey: true });
    expect(port.closeSurface).not.toHaveBeenCalled();
  });

  it("keeps shortcuts in a menu without a frame owner", () => {
    const port = railPort();
    function Host() {
      useSurfaceFrameHotkeys(port);
      return <div role="menu"><button role="menuitem">Preferences</button></div>;
    }
    const item = render(<Host />).getByRole("menuitem");
    item.focus();
    fireEvent.keyDown(item, { key: "w", ctrlKey: true });
    expect(port.closeSurface).not.toHaveBeenCalled();
  });

  it("uses the rail contract to close the focused tab, or the selected tab from the strip", () => {
    const port = railPort();
    const closePane = vi.fn();
    const contract = buildRailContract({
      id: "left",
      label: "Rail",
      header: { mode: "overlay", insetBlockStart: "48px", safeAreaClassName: "" },
      capabilities: createUnavailableCapabilities("fixture"),
      actions: { closePane },
      composition: {
        kind: "tabs", activePaneId: "notes-pane", paneChrome: "tabs", backdrop: "full-rail",
        panes: [
          { paneId: "notes-pane", surfaceId: "notes-surface", title: "Notes" },
          { paneId: "logs-pane", surfaceId: "logs-surface", title: "Logs" },
          { paneId: "locked-pane", surfaceId: "locked-surface", title: "Locked", pinned: true },
        ],
      },
    });
    function Host() {
      useSurfaceFrameHotkeys(port);
      return <RailRegion contract={contract} renderPane={() => null} />;
    }
    const view = render(<Host />);
    const pressClose = (el: Element) => fireEvent.keyDown(el, { key: "w", ctrlKey: true });
    pressClose(view.getByRole("tab", { name: /Logs/ }));
    pressClose(view.getByRole("tablist"));
    pressClose(view.getByRole("tab", { name: /Locked/ }));
    expect(closePane.mock.calls).toEqual([["logs-pane"], ["notes-pane"]]);
    expect(port.closeSurface).not.toHaveBeenCalled();
  });

  it("keeps Ctrl+W in an unrelated tab widget, even within a frame", () => {
    const port = railPort();
    function Host() {
      useSurfaceFrameHotkeys(port);
      return <section data-frame-shortcut-owner={port.state.activeSurfaceId}>
        <div role="tablist"><button role="tab" aria-selected>Overview</button></div>
      </section>;
    }
    const tab = render(<Host />).getByRole("tab");
    tab.focus();
    expect(fireEvent.keyDown(tab, { key: "w", ctrlKey: true })).toBe(false);
    expect(port.closeSurface).not.toHaveBeenCalled();
  });

  it("keeps the context explorer's fixed views open on Ctrl+W", () => {
    const port = railPort();
    function Host() {
      useSurfaceFrameHotkeys(port);
      return <ContextExplorerTabBar activeTab="context" pactViewMode="realtime" expandAllTrees={false}
        onSelectTab={vi.fn()} onPactViewModeChange={vi.fn()} onToggleExpandAll={vi.fn()} />;
    }
    const compare = render(<Host />).getByRole("button", { name: "Compare" });
    compare.focus();
    expect(fireEvent.keyDown(compare, { key: "w", ctrlKey: true })).toBe(false);
    expect(port.closeSurface).not.toHaveBeenCalled();
  });

  it("leaves Close with the framed modal that has focus", () => {
    const port = railPort();
    function Host() {
      useSurfaceFrameHotkeys(port);
      return <div role="dialog" aria-modal="true" tabIndex={-1}><section data-surface-frame="overlay" /></div>;
    }
    const view = render(<Host />);
    const dialog = view.getByRole("dialog");
    dialog.focus();
    dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "w", ctrlKey: true, bubbles: true }));
    expect(port.closeSurface).not.toHaveBeenCalled();
  });

  it("leaves foreground modal keys alone while focus enters or leaves a portal", () => {
    const port = railPort();
    function Host() {
      useSurfaceFrameHotkeys(port);
      return <><button>Background</button><div role="dialog" aria-modal="true"><button>Confirm</button></div></>;
    }
    const view = render(<Host />);
    for (const button of view.getAllByRole("button")) {
      button.focus();
      fireEvent.keyDown(button, { key: "w", ctrlKey: true });
      fireEvent.keyDown(button, { key: "k", ctrlKey: true });
      fireEvent.keyDown(button, { key: "f", ctrlKey: true });
    }
    expect(port.closeSurface).not.toHaveBeenCalled();
    expect(port.floatSurface).not.toHaveBeenCalled();
  });

  it("suppresses the background tab strip's close while dialog focus settles", () => {
    const port = railPort();
    const closeTab = vi.fn();
    function Host() {
      useSurfaceFrameHotkeys(port);
      return <>
        <div role="tablist" {...paneTabStripShortcuts("Notes", closeTab)}>
          <button role="tab" {...paneTabShortcutTarget("Logs")}>Logs</button>
        </div>
        <div role="dialog" aria-modal="true"><button>Confirm</button></div>
      </>;
    }
    const tab = render(<Host />).getByRole("tab");
    tab.focus();
    fireEvent.keyDown(tab, { key: "w", ctrlKey: true });
    expect(closeTab).not.toHaveBeenCalled();
    expect(port.closeSurface).not.toHaveBeenCalled();
  });

  it("moves focus and activates sibling tabs with ArrowRight, ArrowLeft, Home, and End", () => {
    const activated: string[] = [];
    const view = render(
      <div role="tablist" {...paneTabStripShortcuts("a")}>
        <button role="tab" {...paneTabShortcutTarget("a")} onClick={() => activated.push("a")}>A</button>
        <button role="tab" {...paneTabShortcutTarget("b")} onClick={() => activated.push("b")}>B</button>
        <button role="tab" {...paneTabShortcutTarget("c")} onClick={() => activated.push("c")}>C</button>
      </div>,
    );
    const tabs = view.getAllByRole("tab");
    tabs[0]!.focus();
    fireEvent.keyDown(tabs[0]!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(tabs[1]);
    fireEvent.keyDown(tabs[1]!, { key: "End" });
    expect(document.activeElement).toBe(tabs[2]);
    fireEvent.keyDown(tabs[2]!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(tabs[0]);
    fireEvent.keyDown(tabs[0]!, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(tabs[2]);
    fireEvent.keyDown(tabs[2]!, { key: "Home" });
    expect(document.activeElement).toBe(tabs[0]);
    expect(activated).toEqual(["b", "c", "a", "c", "a"]);
  });

  it("refuses an action the placement greys (no link to copy here)", () => {
    const port = railPort();
    expect(runSurfaceFrameAction(port, "copy-link")).toBe(false);
  });

  it("is registered on the window where the app registers shortcuts", () => {
    const port = railPort();
    function Host() {
      useSurfaceFrameHotkeys(port);
      return null;
    }
    render(<Host />);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "w", ctrlKey: true }));
    expect(port.closeSurface).toHaveBeenCalledWith(port.state.activeSurfaceId);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "m", ctrlKey: true }));
    expect(port.maximizeSurface).toHaveBeenCalled();
  });
});

describe("living with the command palette and editors", () => {
  it("Ctrl+K arms the chord even when the palette's capture listener handled it first", () => {
    const port = railPort();
    function Host() {
      useSurfaceFrameHotkeys(port);
      return null;
    }
    // The palette registers first (WorkbenchShell order) and marks Ctrl+K handled.
    const palette = (event: KeyboardEvent) => {
      if (event.ctrlKey && event.key === "k") event.preventDefault();
    };
    window.addEventListener("keydown", palette, true);
    render(<Host />);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "t", ctrlKey: true, cancelable: true }));
    expect(port.moveSurface).toHaveBeenCalledWith(port.state.activeSurfaceId, "main");
    window.removeEventListener("keydown", palette, true);
  });

  it("leaves ordinary typing in the focused palette input after Ctrl+K", () => {
    const port = railPort();
    function Host() {
      useSurfaceFrameHotkeys(port);
      return <input aria-label="Command palette query" />;
    }
    const input = render(<Host />).getByRole("textbox");
    input.focus();
    for (const letter of ["f", "t", "m", "o", "l"]) {
      fireEvent.keyDown(input, { key: "k", ctrlKey: true });
      expect(fireEvent.keyDown(input, { key: letter })).toBe(true);
    }
    expect(port.moveSurface).not.toHaveBeenCalled();
    expect(port.floatSurface).not.toHaveBeenCalled();
    expect(port.maximizeSurface).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input);
  });

  it("inside an editor scope, a key the editor consumes (Vim's Ctrl+W) is left to the editor", () => {
    const port = railPort();
    function Host() {
      useSurfaceFrameHotkeys(port);
      return null;
    }
    render(<Host />);
    const scope = document.createElement("div");
    scope.setAttribute("data-lens-editor-scope", "");
    const editor = document.createElement("div");
    editor.tabIndex = 0;
    scope.append(editor);
    document.body.append(scope);
    editor.addEventListener("keydown", (event) => event.preventDefault());
    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "w", ctrlKey: true, bubbles: true, cancelable: true }));
    expect(port.closeSurface).not.toHaveBeenCalled();
    scope.remove();
  });
});
