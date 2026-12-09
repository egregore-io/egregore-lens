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
import { chatRowSourceAgent, openChatFileInRail } from "./openChatFile";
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

  it("carries the agent whose chat message held the link, for the mock-up's default owner", () => {
    openChatFileInRail("/home/me/Downloads/temp/x-mockups/a.html", { sourceAgent: "coordinator" });
    expect(pendingMockup()).toMatchObject({ path: "/home/me/Downloads/temp/x-mockups/a.html", sourceAgent: "coordinator" });
    const first = pendingMockup()!;
    consumeMockupOpenRequest(first.nonce);
    expect(openMockupInPane("/w/topic-mockups/b.html", { sourceAgent: "bravo" })).toBe(true);
    expect(pendingMockup()).toMatchObject({ path: "/w/topic-mockups/b.html", sourceAgent: "bravo" });
  });

  it("names the agent of an agent's chat row, never the operator's own row", () => {
    expect(chatRowSourceAgent("assistant", { author: { id: "s_1", name: "coordinator", kind: "agent" } })).toBe("coordinator");
    expect(chatRowSourceAgent("assistant", { laneOwner: "bravo" })).toBe("bravo");
    expect(chatRowSourceAgent("assistant", { author: { id: "op", name: "Operator", kind: "human" } })).toBeNull();
    expect(chatRowSourceAgent("user", { laneOwner: "bravo" })).toBeNull();
    expect(chatRowSourceAgent("assistant", undefined)).toBeNull();
  });

  it("leaves other files to Files", () => {
    openChatFileInRail("/w/proj/site/index.html");
    expect(explorerOpens).toEqual([{ path: "/w/proj/site/index.html" }]);
    expect(pendingMockup()).toBeNull();
  });
});
