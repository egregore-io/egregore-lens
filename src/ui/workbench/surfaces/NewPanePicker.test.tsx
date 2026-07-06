// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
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

vi.mock("@/stores/workbench/layout", () => ({
  useLayoutPort: () => ({ convertSurface }),
}));

describe("NewPanePicker", () => {
  beforeEach(() => {
    clearPanePickerContributionsForTest();
    resetNativePanePickerContributionsForTest();
    convertSurface.mockReset();
  });

  afterEach(cleanup);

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

    expect(screen.getByRole("button", { name: /files/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /terminal/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /side chat/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /notes/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /logs/i })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /terminal/i }));

    expect(convertSurface).toHaveBeenCalledWith("surface-picker", {
      kind: "shell",
      title: "Terminal",
    });
  });
});

function renderProps(): PaneContributionRenderProps {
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
    },
  };
}
