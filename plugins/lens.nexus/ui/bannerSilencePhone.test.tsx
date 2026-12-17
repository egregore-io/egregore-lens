// @vitest-environment jsdom
// T-1758: the phone head draws the silenced-banner dot (items marked `phone`)
// and reads the same Lens-wide silence record as the desktop header.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { MobileHeader } from "@/ui/workbench/chrome/MobileHeader";
import type { SurfaceHeaderItem } from "@/ui/workbench/frame/surfaceHeader";
import {
  isBannerSilenced,
  resetBannerSilencesForTest,
  silenceBannerKind,
  useBannerSilences,
} from "./bannerSilence";
import { SilencedBannersDot, silencedDotLabel } from "./components/BannerSilence";

let mockItems: SurfaceHeaderItem[] = [];
let mockAgent: { key: string; subtitle: string; settings: ReactNode } | undefined;

vi.mock("@/stores/workbench/layout", () => ({
  useLayoutPort: () => ({
    state: {
      activeSurfaceId: "surf_one",
      maximized: null,
      floating: [],
      regions: {
        main: { mode: "open", activeSurfaceId: "surf_one", tree: null },
        right: { mode: "closed", activeSurfaceId: null, tree: null },
        left: { mode: "closed", activeSurfaceId: null, tree: null },
        bottom: { mode: "closed", activeSurfaceId: null, tree: null },
      },
      surfaces: { surf_one: { id: "surf_one", kind: "nexus-conversation", title: "one" } },
    },
    openRegion: vi.fn(), restoreRegion: vi.fn(), focusSurface: vi.fn(),
    focusFloatingSurface: vi.fn(), restoreMaximizedSurface: vi.fn(),
  }),
}));
vi.mock("@/ui/workbench/frame/surfaceHeader", () => ({
  useSurfaceHeaderDeclaration: () => ({
    identity: { title: "one", phoneAgent: mockAgent },
    items: mockItems,
  }),
}));
vi.mock("@/ui/workbench/frame/phoneTitleSlot", () => ({ PhoneTitleSlot: () => null }));
vi.mock("@/lib/phoneHistory", () => ({ usePhonePage: () => {}, usePhonePreview: () => {} }));
vi.mock("@/stores/workbench/layout/phoneFilesDrawer", () => ({
  closePhoneFilesDrawer: vi.fn(), reopenPhoneFilesDrawer: vi.fn(), usePhoneFilesDrawer: () => null,
}));
vi.mock("@/stores/workbench/layout/narrowRightRail", () => ({
  requestNarrowRightRailHide: vi.fn(), useNarrowRightRailStashed: () => false,
}));
vi.mock("@/stores/workbench/navigation/NavigationProvider", () => ({
  useNavigation: () => ({ canGoBack: false, canGoForward: false, back: vi.fn(), forward: vi.fn() }),
}));
vi.mock("@/stores/workbench/railShell", () => ({
  closeRailPeek: vi.fn(), setRailShellMode: vi.fn(), useRailShell: () => ({ peek: false }),
}));
vi.mock("@/ui/workbench/routing/openWorkspaceFilesPane", () => ({ revealPhoneFiles: vi.fn() }));
vi.mock("@/ui/workbench/chrome/WorkbenchTileRowExtras", () => ({ useBriefButtonSeat: () => null }));
vi.mock("@/ui/workbench/surfaces/surfaceForDisplay", () => ({ surfaceForDisplay: (s: unknown) => s }));

const entries = [{ kind: "recording-paused" as const, message: "Recording paused — saved history remains available. Gateway recording retryable: upstream_unavailable" }];
const silencedItem: SurfaceHeaderItem = {
  id: "silenced-banners",
  label: silencedDotLabel(entries),
  kind: "item",
  display: "icon",
  phone: true,
  content: <SilencedBannersDot entries={entries} />,
};

/** What the desktop chat reads to decide whether its banner shows. */
function DesktopProbe() {
  const silences = useBannerSilences();
  return (
    <span data-testid="desktop-probe">
      {isBannerSilenced(silences, "recording-paused", "gateway recording retryable: upstream_unavailable", Date.now())
        ? "silenced" : "shown"}
    </span>
  );
}

beforeEach(() => {
  window.localStorage.clear();
  resetBannerSilencesForTest();
  HTMLDialogElement.prototype.showModal = vi.fn();
  HTMLDialogElement.prototype.close = vi.fn();
});
afterEach(() => {
  cleanup();
  mockItems = [];
  mockAgent = undefined;
});

describe("phone head and desktop share the silence", () => {
  it.each([
    ["channel/DM head", undefined],
    ["agent head", { key: "k", subtitle: "Idle", settings: <span>settings</span> }],
  ])("%s draws the dot; Unsilence on the phone clears it for desktop", (_name, agent) => {
    mockAgent = agent;
    mockItems = [silencedItem];
    act(() => silenceBannerKind("recording-paused", "until-change", "gateway recording retryable: upstream_unavailable"));
    render(<><MobileHeader /><DesktopProbe /></>);
    expect(screen.getByTestId("desktop-probe").textContent).toBe("silenced");

    const head = document.querySelector(".lens-phone-head") as HTMLElement;
    const dot = within(head).getByRole("button", { name: "Recording paused (silenced)" });
    fireEvent.click(dot);
    const popover = screen.getByTestId("nexus-silenced-banner-popover");
    expect(popover.textContent).toContain("upstream_unavailable");
    expect(popover.textContent).toContain("Silenced until it changes");
    fireEvent.click(within(popover).getByRole("button", { name: "Unsilence" }));
    expect(screen.getByTestId("desktop-probe").textContent).toBe("shown");
  });

  it("items without `phone` stay out of the phone head", () => {
    mockItems = [{ ...silencedItem, phone: undefined }];
    render(<MobileHeader />);
    expect(screen.queryByTestId("nexus-silenced-banner-dot")).toBeNull();
  });
});
