// @vitest-environment jsdom
import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockOpenSurface = vi.fn();
const mockRestoreRegion = vi.fn();
const mockCloseRegion = vi.fn();
const mockSetSlotOpen = vi.fn();
const mockRunNativeWindowCommand = vi.fn();
const mockOpenNativePaneWindow = vi.fn();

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

describe("TitleBar File menu", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("opens Logs in the bottom dock", () => {
    render(<TitleBar />);

    fireEvent.click(screen.getByRole("button", { name: /logs/i }));

    expect(mockOpenSurface).toHaveBeenCalledWith({
      kind: "logs",
      placement: "split",
      regionAffinity: "bottom",
      title: "Logs",
    });
  });
});
