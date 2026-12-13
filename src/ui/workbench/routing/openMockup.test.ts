// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const readTree = vi.fn();
vi.mock("@/runtime", () => ({
  getLensRuntime: () => ({ workspace: { readTree } }),
  lensRuntimeVisit: () => 1,
}));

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
import { getPhoneFilesDrawer, setPhoneFilesDrawer } from "@/stores/workbench/layout/phoneFilesDrawer";

function pendingMockup() {
  const { result } = renderHook(() => useMockupOpenRequest());
  return result.current;
}

beforeEach(() => {
  readTree.mockReset().mockRejectedValue(new Error("not found"));
  activations.length = 0;
  explorerOpens.length = 0;
  const pending = pendingMockup();
  if (pending) consumeMockupOpenRequest(pending.nonce);
});

describe("opening mock-ups (C47 P2–P3)", () => {
  it("uses the phone drawer for links and More's All mock-ups list", () => {
    document.documentElement.dataset.lensMobile = "1";
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    try {
      openChatFileInRail("/w/proj/mockups/a.html");
      expect(getPhoneFilesDrawer()).toBe("surface-mockups");
      expect(pendingMockup()?.path).toBe("/w/proj/mockups/a.html");
      setPhoneFilesDrawer(null);
      expect(openMockupInPane(null)).toBe(true);
      expect(getPhoneFilesDrawer()).toBe("surface-mockups");
      expect(pendingMockup()).toMatchObject({ path: null, targetSurfaceId: "surface-mockups" });
    } finally {
      setPhoneFilesDrawer(null);
      delete document.documentElement.dataset.lensMobile;
      vi.unstubAllGlobals();
    }
  });

  it.each(["/repo/.git/internal-docs/mockups/demo.html", "/repo/design-mockups/index.html"])(
    "routes %s exclusively to the right Mock-ups pane",
    (path) => {
      expect(openChatFileInRail(path)).toBe(true);
      expect(activations).toEqual([{ paneId: "mockups", options: { slot: "right", reveal: true } }]);
      expect(pendingMockup()).toMatchObject({ path, targetSurfaceId: "surface-mockups" });
      expect(explorerOpens).toEqual([]);
    },
  );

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

  it("recognizes an ancestor owner marker without reading its contents", async () => {
    readTree.mockRejectedValueOnce(new Error("not found"))
      .mockResolvedValueOnce({ root: { name: ".mockup-owner", is_dir: false } });
    const path = "/design/prototypes/pages/home.html";
    openChatFileInRail(path, { sourceAgent: "Alpha" });
    await waitFor(() => expect(pendingMockup()).toMatchObject({ path, sourceAgent: "Alpha" }));
    expect(readTree.mock.calls.map(([key]) => key)).toEqual([
      "/design/prototypes/pages/.mockup-owner", "/design/prototypes/.mockup-owner",
    ]);
    expect(explorerOpens).toEqual([]);
  });

  it("a delayed marker cannot steal focus from the next file", async () => {
    let resolve!: (result: unknown) => void;
    readTree.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    openChatFileInRail("/design/index.html");
    openChatFileInRail("/design/app.ts");
    resolve({ root: { name: ".mockup-owner", is_dir: false } });
    await new Promise(done => setTimeout(done, 0));
    expect(activations.map(a => a.paneId)).toEqual(["files"]);
    expect(pendingMockup()).toBeNull();
  });

  it("leaves other files to Files", async () => {
    openChatFileInRail("/w/proj/site/index.html");
    await waitFor(() => expect(explorerOpens).toEqual([{ path: "/w/proj/site/index.html" }]));
    expect(pendingMockup()).toBeNull();
  });
});
