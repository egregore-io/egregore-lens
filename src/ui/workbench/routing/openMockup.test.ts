// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const activations: Array<{ paneId: string; options: unknown }> = [];
vi.mock("@/ui/workbench/routing", () => ({
  requestPaneActivation: (paneId: string, options: unknown) => {
    activations.push({ paneId, options });
    return paneId === "mockups" ? "surface-mockups" : "surface-files";
  },
}));
const explorerOpens: Array<{ path: string }> = [];
vi.mock("@/stores/workbench/explorer", () => ({
  requestExplorerFileOpen: (path: string) => explorerOpens.push({ path }),
}));

import { consumeMockupOpenRequest, useMockupOpenRequest } from "@/stores/workbench/mockups";
import { openChatFileInRail } from "./openChatFile";
import { openMockupInPane } from "./openMockup";

function pendingMockup() {
  const { result } = renderHook(() => useMockupOpenRequest());
  return result.current;
}

beforeEach(() => {
  activations.length = 0;
  explorerOpens.length = 0;
  const pending = pendingMockup();
  if (pending) consumeMockupOpenRequest(pending.nonce);
});

describe("opening mock-ups (C47 P2–P3)", () => {
  it("reveals the Mock-ups pane on the right and targets it", () => {
    expect(openMockupInPane("/w/topic-mockups/a.html", { ticketId: "T-1040" })).toBe(true);
    expect(activations).toEqual([{ paneId: "mockups", options: { slot: "right", reveal: true } }]);
    expect(pendingMockup()).toMatchObject({
      path: "/w/topic-mockups/a.html",
      ticketId: "T-1040",
      targetSurfaceId: "surface-mockups",
    });
  });

  it("sends a chat attachment that is a mock-up to the Mock-ups pane, not Files", () => {
    openChatFileInRail("/w/proj/mockups/a.html");
    expect(explorerOpens).toEqual([]);
    expect(pendingMockup()?.path).toBe("/w/proj/mockups/a.html");
  });

  it("leaves other files to Files", () => {
    openChatFileInRail("/w/proj/site/index.html");
    expect(explorerOpens).toEqual([{ path: "/w/proj/site/index.html" }]);
    expect(pendingMockup()).toBeNull();
  });
});
