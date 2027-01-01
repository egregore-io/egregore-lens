// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent, screen, cleanup, within } from "@testing-library/react";
import { MobileHeader } from "./MobileHeader";
import { PhoneTitle } from "@/ui/workbench/frame/phonePlaces";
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
  useSurfaceFrameKey: () => "surf_triage",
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
    fireEvent.click(screen.getByRole("button", { name: "More" }));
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
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByText("Resume agent"));

    expect(onResume).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/Stop triage/)).toBeNull();
  });

  it("keeps what floats over a page to its name and signs: the large title rests the name, its signs take the place of More", () => {
    mockItems = [];
    document.documentElement.setAttribute("data-lens-mobile", "");
    document.documentElement.setAttribute("data-lens-phone", "");
    const media = window.matchMedia;
    window.matchMedia = (() => ({ matches: true, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
    try {
      const { rerender } = render(<MobileHeader />);
      const name = () => document.querySelector(".lens-phone-name")!;
      expect(name().hasAttribute("data-rests")).toBe(false);
      expect(screen.getByRole("button", { name: "More" })).toBeTruthy();
      rerender(<><MobileHeader /><PhoneTitle title="Tasks" signs={<button>Search</button>} /></>);
      expect(name().hasAttribute("data-rests")).toBe(true);
      const head = document.querySelector<HTMLElement>(".lens-phone-head")!;
      expect(within(head).getByText("Search")).toBeTruthy();
      expect(within(head).queryByRole("button", { name: "More" })).toBeNull();
      rerender(<MobileHeader />);
      expect(name().hasAttribute("data-rests")).toBe(false);
    } finally {
      window.matchMedia = media;
      document.documentElement.removeAttribute("data-lens-mobile");
      document.documentElement.removeAttribute("data-lens-phone");
    }
  });
});
