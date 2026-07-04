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
const mockRestoreRegion = vi.fn();
const mockCloseRegion = vi.fn();
const mockSetSlotOpen = vi.fn();
const mockRunNativeWindowCommand = vi.fn();
const mockOpenNativePaneWindow = vi.fn();
const { toastMock, logInteractionMock } = vi.hoisted(() => ({
  toastMock: vi.fn(),
  logInteractionMock: vi.fn(),
}));

vi.mock("@/stores/workbench/layout", () => ({
  useLayoutMax: () => ({ setSlotOpen: mockSetSlotOpen }),
  useLayoutPort: () => ({
    closeRegion: mockCloseRegion,
    openSurface: mockOpenSurface,
    restoreRegion: mockRestoreRegion,
    state: {
      regions: {
        left: { mode: "open" },
        right: { mode: "open" },
      },
    },
  }),
}));

vi.mock("@/stores/workbench/windows", () => ({
  useWindowPort: () => ({
    openNativePaneWindow: mockOpenNativePaneWindow,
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

describe("TitleBar File menu", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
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
      cwd: "/home/developer/Projects/egregore-lens",
      leftOpen: true,
      rightOpen: true,
      session: {
        cycle: 42,
        title: "Stale chat title",
      },
    });

    render(<TitleBar contract={contract} />);

    expect(screen.getByRole("button", { name: /action board/i })).toBeTruthy();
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

  it("surfaces rejected native pane opens", async () => {
    mockOpenNativePaneWindow.mockRejectedValueOnce(new Error("bridge closed"));

    render(<TitleBar contract={defaultTitlebarContract()} />);

    fireEvent.click(
      screen.getByRole("button", { name: /context explorer window/i }),
    );

    await waitFor(() => {
      expect(toastMock).toHaveBeenCalledWith({
        kind: "error",
        message: "Could not open Context Explorer window. bridge closed",
      });
    });
    expect(logInteractionMock).toHaveBeenCalledWith(
      "native-window",
      "open-context-explorer-window:error",
      expect.objectContaining({
        paneId: "context_explorer",
        error: "Error: bridge closed",
      }),
    );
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
