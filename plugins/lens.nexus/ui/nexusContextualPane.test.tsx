// @vitest-environment jsdom
// End-to-end acceptance for the Nexus contextual pane (Earl's acceptance):
// from a pane carrying nexus context, the New Pane picker shows the Nexus
// contextual entry; selecting it converts the pane to nexus-context WITH the
// source context materialized; non-context entries still work; a contextful
// entry force-opened without a snapshot fails loud; main is not retargeted.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import {
  clearPanePickerContributionsForTest,
  panePickerOpenInput,
  registerPanePickerContribution,
} from "@/ui/workbench/protocol/panePickerContribution";
import { registerNativePanePickerContributions } from "@/ui/workbench/surfaces/nativePanePickerContributions";
import { NewPanePicker } from "@/ui/workbench/surfaces/NewPanePicker";

const convertSurface = vi.fn();
vi.mock("@/stores/workbench/layout", () => ({ useLayoutPort: () => ({ convertSurface }) }));

const NEXUS_CTX = {
  id: "plugin:lens.nexus:nexus-context",
  owner: "plugin:lens.nexus" as const,
  title: "Nexus (from here)",
  requiresContext: { subjectKinds: ["lens.plugins.nexus.thread", "lens.plugins.nexus.dm", "lens.plugins.nexus.agent"] },
  open: { surfaceId: "nexus-context", defaultRegion: "right" as const, paneContext: { source: "active" as const } },
};

const threadCtx = { subject: { kind: "lens.plugins.nexus.thread", id: "egregore-lens", label: "#egregore-lens" } };

function renderProps(paneOver: Partial<PaneContributionRenderProps["pane"]> = {}): PaneContributionRenderProps {
  return {
    paneId: "new_pane",
    slot: "right",
    pane: { id: "pane-picker", kind: "picker", slot: "right", chrome: "inspector", active: true, surfaceId: "surface-picker", title: "New pane", ...paneOver },
  };
}

describe("Nexus contextual pane — acceptance", () => {
  beforeEach(() => {
    clearPanePickerContributionsForTest();
    registerNativePanePickerContributions();
    registerPanePickerContribution(NEXUS_CTX);
    convertSurface.mockReset();
  });
  afterEach(cleanup);

  it("shows the Nexus contextual entry ONLY when the source pane carries nexus context", () => {
    const { unmount } = render(<NewPanePicker {...renderProps()} />); // no context
    expect(screen.queryByRole("button", { name: /Nexus \(from here\)/i })).toBeNull();
    unmount();
    render(<NewPanePicker {...renderProps({ paneContextBinding: threadCtx })} />);
    expect(screen.getByRole("button", { name: /Nexus \(from here\)/i })).toBeTruthy();
  });

  it("selecting it opens nexus-context with the source context materialized; main not retargeted", () => {
    render(<NewPanePicker {...renderProps({ paneContextBinding: threadCtx })} />);
    fireEvent.click(screen.getByRole("button", { name: /Nexus \(from here\)/i }));
    expect(convertSurface).toHaveBeenCalledWith(
      "surface-picker",
      expect.objectContaining({ paneContextBinding: threadCtx }),
    );
    // descriptive only: no chatBinding fabricated, no chat retarget.
    const openInput = convertSurface.mock.calls[0]![1] as { chatBinding?: unknown };
    expect(openInput.chatBinding).toBeUndefined();
  });

  it("normal non-context entries still open (regression)", () => {
    render(<NewPanePicker {...renderProps({ paneContextBinding: threadCtx })} />);
    fireEvent.click(screen.getByRole("button", { name: /files/i }));
    expect(convertSurface).toHaveBeenCalledWith("surface-picker", expect.objectContaining({ kind: "explorer" }));
  });

  it("force-opening the contextful entry without a snapshot fails loud (§2.5 rule 2)", () => {
    expect(() => panePickerOpenInput(NEXUS_CTX)).toThrow();
  });
});
