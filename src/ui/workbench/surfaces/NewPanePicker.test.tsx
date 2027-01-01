// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import { createDefaultLayout, openSurface } from "@/ui/workbench/protocol";
import {
  clearPanePickerContributionsForTest,
  registerPanePickerContribution,
} from "@/ui/workbench/protocol/panePickerContribution";
import { registerPanePickerSource } from "@/ui/workbench/protocol/panePickerSource";
import { NewPanePicker } from "./NewPanePicker";
import {
  registerNativePanePickerContributions,
  resetNativePanePickerContributionsForTest,
} from "./nativePanePickerContributions";

const convertSurface = vi.fn();
const navigationTo = vi.fn();
const openPanePickerTarget = vi.hoisted(() => vi.fn(() => true) as ReturnType<typeof vi.fn>);
vi.mock("@/plugin/openPanePickerTarget", () => ({ openPanePickerTarget }));
let layoutState = pickerLayout();

function pickerLayout() {
  let next = 0;
  const ids = (prefix: string) => `${prefix}-${++next}`;
  return openSurface(createDefaultLayout(ids), {
    kind: "picker",
    surfaceId: "surface-picker",
    regionAffinity: "right",
  }, ids).state;
}

vi.mock("@/stores/workbench/layout", () => ({
  useLayoutPort: () => ({ state: layoutState, convertSurface }),
}));

vi.mock("@/stores/workbench/navigation/NavigationProvider", () => ({
  useNavigationOptional: () => ({ to: navigationTo }),
}));

/** To the front, unless it is there already, and open. */
function press(name: string) {
  const tab = screen.getByRole("button", { name });
  if (tab.getAttribute("aria-expanded") === "false") fireEvent.click(tab);
  fireEvent.click(tab);
}

describe("NewPanePicker", () => {
  beforeEach(() => {
    // The browser has both, jsdom has neither.
    vi.stubGlobal("CSS", { escape: (text: string) => text });
    window.HTMLElement.prototype.scrollIntoView = vi.fn();
    clearPanePickerContributionsForTest();
    resetNativePanePickerContributionsForTest();
    convertSurface.mockReset();
    navigationTo.mockReset();
    openPanePickerTarget.mockClear();
    layoutState = pickerLayout();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  const folders = () => screen.getAllByRole("region").map((folder) => folder.getAttribute("aria-label"));
  const windowOf = (id: string, order?: number) => registerPanePickerContribution({
    id, owner: `plugin:test.${id}`, title: id, order, open: { surfaceId: id },
  });

  it("keeps the order of the person, and the place of a window whose plugin is gone for a while", () => {
    for (const id of ["Alpha", "Beta", "Gamma"]) windowOf(id);
    const view = render(<NewPanePicker {...renderProps()} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit what stands here" }));
    fireEvent.keyDown(screen.getByRole("button", { name: "Take away Gamma" }), { key: "ArrowUp" });
    fireEvent.click(screen.getByRole("button", { name: "Take away Alpha" }));
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(folders()).toEqual(["Gamma", "Beta"]);
    view.unmount();

    clearPanePickerContributionsForTest();
    for (const id of ["Alpha", "Beta", "Later"]) windowOf(id);
    render(<NewPanePicker {...renderProps()} />);
    expect(folders()).toEqual(["Beta"]);
    // It comes back to its place, also while the page is open. A new one waits until it is added.
    act(() => { windowOf("Gamma"); });
    expect(folders()).toEqual(["Gamma", "Beta"]);
    fireEvent.click(screen.getByRole("button", { name: "Edit what stands here" }));
    expect(screen.getByRole("button", { name: "Add Later" })).toBeTruthy();
  });

  it("brings a folder to the front with a press, never by pointing, and opens it with the next press", () => {
    vi.useFakeTimers();
    try {
      for (const id of ["Alpha", "Beta"]) windowOf(id);
      render(<NewPanePicker {...renderProps()} />);
      const beta = screen.getByRole("button", { name: "Beta" });
      fireEvent.pointerOver(beta, { clientX: 200, clientY: 80 });
      act(() => { vi.advanceTimersByTime(1000); });
      expect(beta.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(beta);
      expect(beta.getAttribute("aria-expanded")).toBe("true");
      expect(convertSurface).not.toHaveBeenCalled();
      fireEvent.click(beta);
      expect(convertSurface).toHaveBeenCalledWith("surface-picker", expect.objectContaining({ extensionSurfaceId: "Beta" }));
    } finally { vi.useRealTimers(); }
  });

  it("shows the whole list of a window that chooses one, and turns the pane into the one that is pressed", () => {
    windowOf("Agents");
    const names = ["Ada", "Ben", "Cleo", "Dora"];
    const rows = names.map((label) => ({ id: label, label, open: () => ({ surfaceId: "chat", title: label }) }));
    const stop = registerPanePickerSource("Agents", {
      choosesOne: true,
      read: () => ({ rows: rows.slice(0, 3), all: "All 4 agents" }),
      find: (text) => rows.filter(({ label }) => label.toLowerCase().includes(text)),
      subscribe: () => () => {},
    });
    render(<NewPanePicker {...renderProps()} />);
    fireEvent.click(screen.getByRole("button", { name: "All 4 agents" }));
    expect(screen.getAllByRole("option").map((row) => row.textContent)).toEqual(names);
    expect(convertSurface).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("option", { name: "Dora" }));
    expect(openPanePickerTarget).toHaveBeenLastCalledWith(expect.anything(), "surface-picker", "test.Agents", { surfaceId: "chat", title: "Dora" });

    fireEvent.click(screen.getByRole("button", { name: "Agents" }));
    expect(folders()).toEqual(["Agents"]);
    stop();
  });

  it("puts the windows that do not fit into the last folder, and opens them from there", () => {
    for (let index = 0; index < 20; index += 1) windowOf(`Window ${index}`, index);
    render(<NewPanePicker {...renderProps()} />);
    expect(folders().at(-1)).toBe("More");
    fireEvent.click(within(screen.getByRole("region", { name: "More" })).getByRole("button", { name: "Window 19" }));
    expect(convertSurface).toHaveBeenCalledWith("surface-picker", expect.objectContaining({ extensionSurfaceId: "Window 19" }));
  });

  it("opens what Enter and a press choose: best found first, and where the row leads now", () => {
    let session = "first";
    const row = (label: string) => ({ id: label, label, open: () => ({ surfaceId: "chat", params: { label, session } }) });
    windowOf("Agents");
    const stop = registerPanePickerSource("Agents", {
      read: () => ({ rows: [row("Kepi")] }),
      find: (text) => ["Kepi", "Spire", "Pim", "Pinta"].filter((name) => name.toLowerCase().includes(text)).map(row),
      subscribe: () => () => {},
    });
    render(<NewPanePicker {...renderProps()} />);
    fireEvent.click(screen.getByRole("button", { name: "Kepi" }));
    session = "second";
    fireEvent.click(screen.getByRole("button", { name: "Kepi" }));
    const line = screen.getByRole("combobox");
    fireEvent.change(line, { target: { value: "pi" } });
    expect(screen.getAllByRole("option").map((found) => found.textContent)).toEqual(["Pim", "Pinta", "Kepi"]);
    expect(screen.getByRole("button", { name: "Show all 4" })).toBeTruthy();
    fireEvent.keyDown(line, { key: "ArrowDown" });
    fireEvent.keyDown(line, { key: "Enter" });
    stop();
    expect(openPanePickerTarget.mock.calls.map(([, , , target]) => target.params)).toEqual([
      { label: "Kepi", session: "first" }, { label: "Kepi", session: "second" }, { label: "Pinta", session: "second" },
    ]);
  });

  it("renders the provider's logo instead of a generic picker icon", () => {
    registerPanePickerContribution({
      id: "test.logo",
      owner: "plugin:test.brand",
      title: "Branded pane",
      icon: "SquareTerminal",
      Icon: ({ className }) => <span className={className} data-testid="plugin-logo" />,
      open: { surfaceId: "home" },
    });
    render(<NewPanePicker {...renderProps()} />);
    const folder = screen.getByRole("button", { name: "Branded pane" });
    expect(folder.contains(screen.getByTestId("plugin-logo"))).toBe(true);
    expect(folder.querySelector("svg")).toBeNull();
  });

  it("renders pane picker contributions and opens their declared surface", () => {
    registerPanePickerContribution({
      id: "test.custom",
      owner: "core",
      title: "Custom",
      description: "Open custom pane",
      icon: "SquareTerminal",
      open: {
        surfaceId: "shell",
        defaultRegion: "right",
        defaultPlacement: "tab",
        params: { source: "test" },
      },
    });

    render(<NewPanePicker {...renderProps()} />);

    fireEvent.click(screen.getByRole("button", { name: "Custom" }));

    expect(convertSurface).toHaveBeenCalledWith("surface-picker", {
      kind: "shell",
      title: "Custom",
      regionAffinity: "right",
      placement: "tab",
      params: { source: "test" },
    });
  });

  it("renders native pane picker options through the shared contribution door", () => {
    registerNativePanePickerContributions();

    render(<NewPanePicker {...renderProps()} />);

    expect(screen.getByRole("button", { name: "Files" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Side chat" })).toBeTruthy();
    for (const away of ["Notes", "Logs", "Files in center"]) {
      expect(screen.queryByRole("button", { name: away })).toBeNull();
    }

    press("Terminal");

    // The picker lives on the rail: EVERY window (terminal included) converts
    // the picker pane in place instead of navigating the main view. Main
    // terminals only open via the plugin terminal plane (PluginNavBridge).
    expect(convertSurface).toHaveBeenCalledWith("surface-picker", {
      kind: "terminal",
      title: "Terminal",
      regionAffinity: "right",
      placement: "tab",
      terminalBinding: {
        endpoint: {
          endpointId: "local-shell",
          providerId: "lens.plugins.local.terminal",
          resizePty: true,
          title: "Terminal",
          writable: true,
        },
      },
    });
    expect(navigationTo).not.toHaveBeenCalled();
  });

  it("offers no terminal where Lens cannot start a shell", () => {
    vi.stubGlobal("lensElectron", { localShells: false });
    try {
      registerNativePanePickerContributions();
      render(<NewPanePicker {...renderProps()} />);
      expect(screen.queryByRole("button", { name: /terminal/i })).toBeNull();
      expect(screen.getByRole("button", { name: "Files" })).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("native scaffold entries stamp active context scope when the picker carries one", () => {
    const contextScopeBinding = {
      mode: "fixed" as const,
      target: { kind: "egregore.session", id: "session-1" },
    };
    registerNativePanePickerContributions();

    render(<NewPanePicker {...renderProps({ contextScopeBinding })} />);
    press("Files");

    expect(convertSurface).toHaveBeenCalledWith(
      "surface-picker",
      expect.objectContaining({
        kind: "files",
        contextScopeBinding,
      }),
    );
  });

  it("offers one Files rail element and no separate Editor", () => {
    registerNativePanePickerContributions();
    render(<NewPanePicker {...renderProps()} />);
    expect(screen.queryByRole("button", { name: /editor/i })).toBeNull();
    press("Files");
    expect(convertSurface).toHaveBeenCalledWith("surface-picker", expect.objectContaining({
      kind: "files", title: "Files", regionAffinity: "right",
    }));
    expect(navigationTo).not.toHaveBeenCalled();
  });
});

describe("NewPanePicker context (C16 T9)", () => {
  beforeEach(() => {
    clearPanePickerContributionsForTest();
    resetNativePanePickerContributionsForTest();
    convertSurface.mockReset();
    navigationTo.mockReset();
  });
  afterEach(cleanup);

  const threadCtx = { subject: { kind: "lens.thread", id: "t1" } };

  it("hides a context-requiring contribution when the pane snapshot lacks matching context", () => {
    registerPanePickerContribution({
      id: "test.ctx",
      owner: "core",
      title: "Contextual",
      requiresContext: { subjectKinds: ["lens.thread"] },
      open: { surfaceId: "chat" },
    });
    render(<NewPanePicker {...renderProps()} />); // pane has NO paneContextBinding
    expect(screen.queryByRole("button", { name: /contextual/i })).toBeNull();
  });

  it("shows the contribution and materializes context from the captured pane snapshot on select", () => {
    registerPanePickerContribution({
      id: "test.ctx",
      owner: "core",
      title: "Contextual",
      requiresContext: { subjectKinds: ["lens.thread"] },
      open: { surfaceId: "chat", paneContext: { source: "active" } },
    });
    render(<NewPanePicker {...renderProps({ paneContextBinding: threadCtx })} />);
    fireEvent.click(screen.getByRole("button", { name: "Contextual" }));
    expect(convertSurface).toHaveBeenCalledWith(
      "surface-picker",
      expect.objectContaining({ paneContextBinding: threadCtx }),
    );
  });
});

describe("NewPanePicker context scope (C17)", () => {
  beforeEach(() => {
    clearPanePickerContributionsForTest();
    resetNativePanePickerContributionsForTest();
    convertSurface.mockReset();
  });
  afterEach(cleanup);

  const projectScope = {
    mode: "scope" as const,
    scope: { kind: "lens.project", id: "proj-1" },
  };

  it("hides a scope-requiring contribution when the picker pane snapshot lacks matching scope", () => {
    registerPanePickerContribution({
      id: "test.scope",
      owner: "core",
      title: "Scoped files",
      requiresContextScope: { modes: ["scope"] },
      open: {
        surfaceId: "files",
        contextScopeBinding: { source: "active" },
      },
    });

    render(<NewPanePicker {...renderProps()} />);

    expect(screen.queryByRole("button", { name: /scoped files/i })).toBeNull();
  });

  it("shows a scope-requiring contribution and materializes scope from the captured pane snapshot", () => {
    registerPanePickerContribution({
      id: "test.scope",
      owner: "core",
      title: "Scoped files",
      requiresContextScope: { modes: ["scope"] },
      open: {
        surfaceId: "files",
        defaultRegion: "right",
        defaultPlacement: "tab",
        contextScopeBinding: { source: "active" },
      },
    });

    render(<NewPanePicker {...renderProps({ contextScopeBinding: projectScope })} />);
    fireEvent.click(screen.getByRole("button", { name: "Scoped files" }));

    expect(convertSurface).toHaveBeenCalledWith(
      "surface-picker",
      expect.objectContaining({
        contextScopeBinding: projectScope,
        placement: "tab",
        regionAffinity: "right",
      }),
    );
  });
});

function renderProps(
  paneOver: Partial<PaneContributionRenderProps["pane"]> = {},
): PaneContributionRenderProps {
  return {
    paneId: "new_pane",
    slot: "right",
    pane: {
      id: "pane-picker",
      kind: "picker",
      slot: "right",
      chrome: "inspector",
      active: true,
      surfaceId: "surface-picker",
      title: "New pane",
      ...paneOver,
    },
  };
}
