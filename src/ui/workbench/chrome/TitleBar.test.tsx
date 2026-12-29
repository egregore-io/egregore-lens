// @vitest-environment jsdom
import React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockOpenSurface = vi.fn();
const mockOpenFloatingSurface = vi.fn(() => "ctx-float-1");
const mockFloatSurface = vi.fn();
const mockRestoreRegion = vi.fn();
const mockCloseRegion = vi.fn();
const mockRunNativeWindowCommand = vi.fn();
let mockFloatingOverlays: Array<{ id: string; ref: { surfaceId: string } }> = [];
const { toastMock, logInteractionMock } = vi.hoisted(() => ({
  toastMock: vi.fn(),
  logInteractionMock: vi.fn(),
}));

vi.mock("@/stores/workbench/layout", () => ({
  useLayoutPort: () => ({
    closeRegion: mockCloseRegion,
    openSurface: mockOpenSurface,
    openFloatingSurface: mockOpenFloatingSurface,
    floatSurface: mockFloatSurface,
    restoreRegion: mockRestoreRegion,
    getState: () => ({
      floating: mockFloatingOverlays,
      regions: {
        left: { mode: "open" },
        right: { mode: "open" },
      },
    }),
    state: {
      floating: mockFloatingOverlays,
      regions: {
        left: { mode: "open" },
        right: { mode: "open" },
      },
    },
  }),
}));

vi.mock("@/stores/workbench/windows", () => ({
  useWindowPort: () => ({
    runNativeWindowCommand: mockRunNativeWindowCommand,
  }),
}));

vi.mock("@/stores/toasts", () => ({
  toast: toastMock,
}));

vi.mock("@/lib/interactionLog", () => ({
  logInteraction: logInteractionMock,
}));

vi.mock("@/ui/workbench/routing", () => ({
  requestPaneActivation: vi.fn(),
}));

vi.mock("@/ui/workbench/protocol", () => ({
  activePaneContributionIdForState: () => "chat",
  isAppPaneContributionId: () => false,
}));

vi.mock("@/ui/design/primitives", () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement("button", props, children),
  IconButton: ({
    children,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement("button", props, children),
  DropdownMenu: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DropdownMenuItem: ({
    children,
    disabled,
    onSelect,
  }: {
    children: React.ReactNode;
    disabled?: boolean;
    onSelect?: () => void;
  }) => (
    <button type="button" disabled={disabled} onClick={onSelect}>
      {children}
    </button>
  ),
  DropdownMenuLabel: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
}));

import { TitleBar } from "./TitleBar";
import { buildTitlebarContract } from "@/ui/workbench/contracts/buildTitlebarContract";
import { setActiveViewSlotLocks } from "@/stores/workbench/layout/viewSlotLocks";
import { getRailShellState, resetRailShellForTests } from "@/stores/workbench/railShell";

describe("TitleBar File menu", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFloatingOverlays = [];
    mockOpenFloatingSurface.mockImplementation(() => {
      mockFloatingOverlays = [{ id: "ov-ctx", ref: { surfaceId: "ctx-float-1" } }];
      return "ctx-float-1";
    });
  });

  afterEach(() => {
    setActiveViewSlotLocks({});
    resetRailShellForTests();
    cleanup();
  });

  it("opens Logs in the bottom dock", () => {
    render(<TitleBar contract={defaultTitlebarContract()} />);

    fireEvent.click(screen.getByRole("button", { name: /logs/i }));

    expect(mockOpenSurface).toHaveBeenCalledWith({
      kind: "logs",
      placement: "split",
      regionAffinity: "bottom",
      title: "Logs",
    });
  });

  it("renders the primary chip from the titlebar contract", () => {
    const contract = buildTitlebarContract({
      activeContribution: null,
      activeProfileName: "Haiku test",
      activeSurface: {
        id: "action-board",
        kind: "extension",
        title: "Action Board",
        closePolicy: "close-leaf",
        regionAffinity: "main",
      },
      cwd: "/home/user/Projects/egregore-lens",
      leftOpen: true,
      rightOpen: true,
      session: {
        cycle: 42,
        title: "Stale chat title",
      },
    });

    render(<TitleBar contract={contract} />);

    expect(screen.getByRole("button", { name: /action board/i })).toBeTruthy();
    // The surface chip is the one that gives up width: its label is the
    // single-line ellipsis span, the profile chip keeps its size.
    const primaryChip = screen.getByRole("button", { name: /action board/i });
    expect(primaryChip.getAttribute("data-elide")).toBe("true");
    expect(screen.getByText("Action Board").classList.contains("lens-shell-titlebar-chip-label")).toBe(true);
    expect(screen.getByText("Haiku test").closest("button")?.hasAttribute("data-elide")).toBe(false);
    expect(screen.queryByText("Stale chat title")).toBeNull();
    expect(screen.getByText("Haiku test")).toBeTruthy();
    expect(screen.getByText("~/Projects/egregore-lens")).toBeTruthy();
  });

  it("keeps the menu separator before the rail toggle item", () => {
    const { container } = render(
      <TitleBar contract={defaultTitlebarContract()} />,
    );

    const separator = container.querySelector("hr");
    const railToggle = screen.getByRole("button", { name: /hide sidebar/i });

    expect(separator?.compareDocumentPosition(railToggle)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it("surfaces rejected native window commands", async () => {
    mockRunNativeWindowCommand.mockRejectedValueOnce(new Error("transport down"));

    render(<TitleBar contract={defaultTitlebarContract()} />);

    fireEvent.click(screen.getByRole("button", { name: /minimize/i }));

    await waitFor(() => {
      expect(toastMock).toHaveBeenCalledWith({
        kind: "error",
        message: "Could not minimize window. transport down",
      });
    });
    expect(logInteractionMock).toHaveBeenCalledWith(
      "native-window",
      "window-minimize:error",
      expect.objectContaining({
        command: "minimize",
        error: "Error: transport down",
      }),
    );
  });

  it("opens Context Explorer Window on the in-workbench floating host instead of a separate OS window", () => {
    render(<TitleBar contract={defaultTitlebarContract()} />);

    fireEvent.click(
      screen.getByRole("button", { name: /context explorer window/i }),
    );

    expect(mockOpenFloatingSurface).toHaveBeenCalledWith({
      kind: "context",
      regionAffinity: "right",
      title: "Context Explorer",
    });
    expect(mockFloatSurface).not.toHaveBeenCalled();

    // If Context Explorer is already docked (not in state.floating), float it.
    mockOpenFloatingSurface.mockImplementationOnce(() => {
      mockFloatingOverlays = [];
      return "ctx-docked-1";
    });
    fireEvent.click(
      screen.getByRole("button", { name: /context explorer window/i }),
    );
    expect(mockFloatSurface).toHaveBeenCalledWith("ctx-docked-1");
  });

  it("disables and refuses rail-toggle during a locked takeover without mutating Projects rail shell mode", () => {
    setActiveViewSlotLocks({ left: { mode: "locked-open" } });
    const lockedContract = buildTitlebarContract({
      activeContribution: null,
      activeProfileName: null,
      activeSurface: null,
      cwd: null,
      leftOpen: true,
      leftLocked: true,
      rightOpen: true,
      session: { cycle: null, title: "New conversation" },
    });

    const { rerender } = render(<TitleBar contract={lockedContract} />);
    const lockedBtn = screen.getByRole("button", { name: /hide sidebar/i }) as HTMLButtonElement;
    expect(lockedBtn.disabled).toBe(true);
    fireEvent.click(lockedBtn);
    expect(getRailShellState().mode).toBe("expanded");

    // Even if an unlocked contract item is clicked while lock is active, TitleBar refuses mutation.
    rerender(<TitleBar contract={defaultTitlebarContract()} />);
    fireEvent.click(screen.getByRole("button", { name: /hide sidebar/i }));
    expect(getRailShellState().mode).toBe("expanded");

    // Once locks clear, collapsing transitions Projects rail to spine and showing restores expanded.
    setActiveViewSlotLocks({});
    fireEvent.click(screen.getByRole("button", { name: /hide sidebar/i }));
    expect(getRailShellState().mode).toBe("spine");

    const showContract = buildTitlebarContract({
      activeContribution: null,
      activeProfileName: null,
      activeSurface: null,
      cwd: null,
      leftOpen: false,
      rightOpen: true,
      session: { cycle: null, title: "New conversation" },
    });
    rerender(<TitleBar contract={showContract} />);
    fireEvent.click(screen.getByRole("button", { name: /show sidebar/i }));
    expect(getRailShellState().mode).toBe("expanded");
    expect(mockRestoreRegion).toHaveBeenCalledWith("left");
  });

  it("offers Main window and omits rail-toggle in a separate window file menu", () => {
    const focusWindow = vi.fn(async () => true);
    const prevElectron = (window as { lensElectron?: unknown }).lensElectron;
    (window as { lensElectron?: unknown }).lensElectron = { focusWindow };
    try {
      const popoutContract = buildTitlebarContract({
        activeContribution: null,
        activeProfileName: null,
        activeSurface: null,
        cwd: null,
        leftOpen: false,
        leftLocked: true,
        popout: true,
        rightOpen: false,
        session: { cycle: null, title: "Separate chat" },
      });
      render(<TitleBar contract={popoutContract} />);
      expect(screen.queryByRole("button", { name: /hide sidebar|show sidebar/i })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: /main window/i }));
      expect(focusWindow).toHaveBeenCalledWith("main");
    } finally {
      (window as { lensElectron?: unknown }).lensElectron = prevElectron;
    }
  });
});

function defaultTitlebarContract() {
  return buildTitlebarContract({
    activeContribution: null,
    activeProfileName: null,
    activeSurface: null,
    cwd: null,
    leftOpen: true,
    rightOpen: true,
    session: {
      cycle: null,
      title: "New conversation",
    },
  });
}
