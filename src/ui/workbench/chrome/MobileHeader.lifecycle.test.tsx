// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent, screen, cleanup } from "@testing-library/react";
import { MobileHeader } from "./MobileHeader";
import type { SurfaceHeaderItem } from "@/ui/workbench/frame/surfaceHeader";

let mockItems: SurfaceHeaderItem[] = [];
let mockAgent: { key: string; subtitle: string; settings: React.ReactNode } | undefined;

vi.mock("@/stores/workbench/layout", () => ({
  useLayoutPort: () => ({
    state: {
      activeSurfaceId: "surf_triage",
      maximized: null,
      floating: [],
      regions: {
        main: { mode: "open", activeSurfaceId: "surf_triage", tree: null },
        right: { mode: "closed", activeSurfaceId: null, tree: null },
        left: { mode: "closed", activeSurfaceId: null, tree: null },
        bottom: { mode: "closed", activeSurfaceId: null, tree: null },
      },
      surfaces: {
        surf_triage: { id: "surf_triage", kind: "nexus-conversation", title: "triage" },
      },
    },
    openRegion: vi.fn(),
    restoreRegion: vi.fn(),
    focusSurface: vi.fn(),
    focusFloatingSurface: vi.fn(),
    restoreMaximizedSurface: vi.fn(),
  }),
}));

vi.mock("@/ui/workbench/frame/surfaceHeader", () => ({
  useSurfaceHeaderDeclaration: () => ({
    identity: { title: "triage", phoneAgent: mockAgent },
    items: mockItems,
  }),
}));

vi.mock("@/ui/workbench/frame/phoneTitleSlot", () => ({
  PhoneTitleSlot: () => null,
}));

vi.mock("@/lib/phoneHistory", () => ({
  usePhonePage: () => {},
  usePhonePreview: () => {},
}));

vi.mock("@/stores/workbench/layout/phoneFilesDrawer", () => ({
  closePhoneFilesDrawer: vi.fn(),
  reopenPhoneFilesDrawer: vi.fn(),
  usePhoneFilesDrawer: () => null,
}));

vi.mock("@/stores/workbench/layout/narrowRightRail", () => ({
  requestNarrowRightRailHide: vi.fn(),
  useNarrowRightRailStashed: () => false,
}));

vi.mock("@/stores/workbench/navigation/NavigationProvider", () => ({
  useNavigation: () => ({ canGoBack: false, canGoForward: false, back: vi.fn(), forward: vi.fn() }),
}));

vi.mock("@/stores/workbench/railShell", () => ({
  closeRailPeek: vi.fn(),
  setRailShellMode: vi.fn(),
  useRailShell: () => ({ peek: false }),
}));

vi.mock("@/ui/workbench/routing/openWorkspaceFilesPane", () => ({
  revealPhoneFiles: vi.fn(),
}));

vi.mock("./WorkbenchTileRowExtras", () => ({
  useBriefButtonSeat: () => null,
}));

vi.mock("@/ui/workbench/surfaces/surfaceForDisplay", () => ({
  surfaceForDisplay: (s: unknown) => s,
}));

describe("MobileHeader Stop confirmation", () => {
  beforeEach(() => {
    HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    });
    HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
      this.removeAttribute("open");
    });
  });

  afterEach(() => {
    mockAgent = undefined;
    cleanup();
  });

  it("opens agent actions from the title without a tools row and revokes confirmation on retarget", () => {
    const stop = vi.fn();
    mockItems = [
      { id: "chat-tools", label: "Shell and Inbox", kind: "center", content: null },
      { id: "stop-agent", label: "Stop agent", kind: "tool", fold: "always", onSelect: stop },
    ];
    mockAgent = { key: "first", subtitle: "Idle", settings: <label>Auto-accept</label> };
    const { rerender } = render(<MobileHeader />);
    expect(screen.queryByLabelText("Chat tools")).toBeNull();
    fireEvent.click(screen.getByLabelText("Agent settings: triage"));
    expect(screen.getByText("Auto-accept")).toBeTruthy();
    fireEvent.click(screen.getByText("Stop agent"));
    expect(screen.getByText("Confirm stop")).toBeTruthy();
    mockAgent = { ...mockAgent, key: "second" };
    rerender(<MobileHeader />);
    expect(screen.queryByText("Confirm stop")).toBeNull();
    expect(stop).not.toHaveBeenCalled();
  });

  it("requires confirmation for Stop on mobile and does not fire on Cancel", () => {
    const onStop = vi.fn();
    mockItems = [
      { id: "stop-agent", label: "Stop agent", kind: "tool", display: "text", fold: "always", onSelect: onStop },
    ];

    render(<MobileHeader />);
    fireEvent.click(screen.getByRole("button", { name: "Open tabs" }));
    fireEvent.click(screen.getByText("Stop agent"));

    expect(onStop).not.toHaveBeenCalled();
    expect(screen.getByText("Stop triage?")).toBeTruthy();

    fireEvent.click(screen.getByText("Cancel"));
    expect(onStop).not.toHaveBeenCalled();

    // Tap Stop again and confirm.
    fireEvent.click(screen.getByText("Stop agent"));
    fireEvent.click(screen.getByText("Confirm stop"));
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("runs Resume immediately on mobile without confirmation", () => {
    const onResume = vi.fn();
    mockItems = [
      { id: "resume-agent", label: "Resume agent", kind: "tool", display: "text", fold: "always", onSelect: onResume },
    ];

    render(<MobileHeader />);
    fireEvent.click(screen.getByRole("button", { name: "Open tabs" }));
    fireEvent.click(screen.getByText("Resume agent"));

    expect(onResume).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/Stop triage/)).toBeNull();
  });
});
