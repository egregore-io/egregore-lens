// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import { createDefaultLayout, openSurface } from "@/ui/workbench/protocol";
import {
  clearPanePickerContributionsForTest,
  registerPanePickerContribution,
} from "@/ui/workbench/protocol/panePickerContribution";
import { NewPanePicker } from "./NewPanePicker";
import {
  registerNativePanePickerContributions,
  resetNativePanePickerContributionsForTest,
} from "./nativePanePickerContributions";

const convertSurface = vi.fn();
const navigationTo = vi.fn();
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

describe("NewPanePicker", () => {
  beforeEach(() => {
    clearPanePickerContributionsForTest();
    resetNativePanePickerContributionsForTest();
    convertSurface.mockReset();
    navigationTo.mockReset();
    layoutState = pickerLayout();
  });

  afterEach(cleanup);

  it("does not center via justify-content (u-center) so overflowing cards keep row 1 reachable at scrollTop 0", () => {
    registerNativePanePickerContributions();
    const view = render(<NewPanePicker {...renderProps()} />);
    const root = view.container.querySelector<HTMLElement>(".lens-new-pane")!;
    expect(root.classList.contains("u-center")).toBe(false);
    const css = readFileSync(resolve(__dirname, "./new-pane-picker.css"), "utf8");
    expect(css).toMatch(/\.lens-new-pane\s*\{[^}]*min-height:\s*100%/);
    expect(css).toMatch(/\.lens-new-pane-grid\s*\{[^}]*margin-block:\s*auto/);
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
    expect(screen.getByTestId("plugin-logo").className).toBe("lens-new-pane-card-icon");
    expect(screen.getByRole("button", { name: "Branded pane" }).querySelector("svg")).toBeNull();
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

    fireEvent.click(screen.getByRole("button", { name: /custom/i }));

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
    expect(screen.getByRole("button", { name: /terminal/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /side chat/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /notes/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /logs/i })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /terminal/i }));

    // The picker lives on the rail: EVERY card (terminal included) converts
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
    fireEvent.click(screen.getByRole("button", { name: "Files" }));

    expect(convertSurface).toHaveBeenCalledWith(
      "surface-picker",
      expect.objectContaining({
        kind: "files",
        contextScopeBinding,
      }),
    );
  });

  it("v5a: offers one Files rail element (no separate Editor) and Files in center through navigation", () => {
    registerNativePanePickerContributions();
    render(<NewPanePicker {...renderProps()} />);
    expect(screen.queryByTestId("newpane-editor")).toBeNull();
    expect(screen.queryByRole("button", { name: /editor/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Files" }));
    expect(convertSurface).toHaveBeenCalledWith("surface-picker", expect.objectContaining({
      kind: "files", title: "Files", regionAffinity: "right",
    }));
    fireEvent.click(screen.getByRole("button", { name: "Files in center" }));
    expect(navigationTo).toHaveBeenCalledWith({ kind: "files" });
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
    fireEvent.click(screen.getByRole("button", { name: /contextual/i }));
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
    fireEvent.click(screen.getByRole("button", { name: /scoped files/i }));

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
