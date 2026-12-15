// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import { createDefaultLayout, openSurface } from "@/ui/workbench/protocol";
import {
  clearPanePickerContributionsForTest,
  registerPanePickerContribution,
} from "@/ui/workbench/protocol/panePickerContribution";
import { registerNativePanePickerContributions } from "@/ui/workbench/surfaces/nativePanePickerContributions";
import { NewPanePicker } from "@/ui/workbench/surfaces/NewPanePicker";

const convertSurface = vi.fn();
function pickerLayout() {
  let next = 0;
  const ids = (prefix: string) => `${prefix}-${++next}`;
  return openSurface(createDefaultLayout(ids), {
    kind: "picker",
    surfaceId: "surface-picker",
    regionAffinity: "right",
  }, ids).state;
}
let layoutState = pickerLayout();
vi.mock("@/stores/workbench/layout", () => ({ useLayoutPort: () => ({ state: layoutState, convertSurface }) }));

// NewPanePicker now rides the L2 nav door for main-affinity terminal picks
// (terminal-pty phase 4); this picker-in-isolation test provides the hook the
// same way it provides the layout port.
const navigationTo = vi.fn();
vi.mock("@/stores/workbench/navigation/NavigationProvider", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useNavigation: () => ({ to: navigationTo }),
}));

const NEXUS_CHOOSER = {
  id: "plugin:lens.nexus:nexus-context",
  owner: "plugin:lens.nexus" as const,
  title: "Nexus",
  description: "Choose a thread or agent",
  open: { surfaceId: "nexus-context", defaultRegion: "right" as const },
};

function renderProps(paneOver: Partial<PaneContributionRenderProps["pane"]> = {}): PaneContributionRenderProps {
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

describe("Nexus chooser pane — New Pane acceptance", () => {
  beforeEach(() => {
    clearPanePickerContributionsForTest();
    registerNativePanePickerContributions();
    registerPanePickerContribution(NEXUS_CHOOSER);
    convertSurface.mockReset();
    navigationTo.mockReset();
    layoutState = pickerLayout();
  });
  afterEach(cleanup);

  it("shows the Nexus chooser entry without requiring source context", () => {
    render(<NewPanePicker {...renderProps()} />);
    expect(screen.getByRole("button", { name: /Nexus/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Nexus \(from here\)/i })).toBeNull();
  });

  it("selecting Nexus opens the chooser pane without chat or provenance identity", () => {
    render(<NewPanePicker {...renderProps()} />);
    fireEvent.click(screen.getByRole("button", { name: /Nexus/i }));

    expect(convertSurface).toHaveBeenCalledWith(
      "surface-picker",
      expect.objectContaining({
        kind: "extension",
        extensionId: "lens.nexus",
        extensionSurfaceId: "nexus-context",
      }),
    );
    const openInput = convertSurface.mock.calls[0]![1] as {
      chatBinding?: unknown;
      paneContextBinding?: unknown;
    };
    expect(openInput.chatBinding).toBeUndefined();
    expect(openInput.paneContextBinding).toBeUndefined();
  });

  it("normal non-Nexus entries still open", () => {
    render(<NewPanePicker {...renderProps()} />);
    fireEvent.click(screen.getByRole("button", { name: /^files$/i }));
    expect(convertSurface).toHaveBeenCalledWith(
      "surface-picker",
      expect.objectContaining({ kind: "files" }),
    );
  });
});
