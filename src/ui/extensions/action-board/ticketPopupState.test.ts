// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import * as store from "./ticketPopupState";
import * as mounted from "./actionBoardTicketOpen";

vi.mock("./actionBoardStore", () => ({ readActionBoardItems: () => [] }));
vi.mock("@/ui/extensions/host", () => ({
  registerTicketOpener: vi.fn(),
  isOverlayHostMounted: () => true,
  getOverlay: () => () => null,
  openOverlay: vi.fn(),
  closeOverlayKind: vi.fn(),
}));

it("keeps the mounted popup in sync when Fast Refresh replaces ticket openers", async () => {
  const seen: Array<string | null> = [];
  const unsubscribe = mounted.subscribeTicketPopup(() => {
    seen.push(mounted.readTicketPopup()?.taskRef ?? null);
  });
  // The host remains mounted while the renderer and its opener are re-evaluated.
  vi.doMock("./ticketPopupState", () => store);
  try {
    for (const ref of ["T-1", "T-2"]) {
      vi.resetModules();
      const refreshed = await import("./actionBoardTicketOpen");
      expect(refreshed.openTicketPopup).not.toBe(mounted.openTicketPopup);
      expect(refreshed.openTicketPopup({ id: ref, ref })).toBe(true);
      expect(mounted.readTicketPopup()?.taskRef).toBe(ref);
      mounted.closeTicketPopup();
      expect(refreshed.readTicketPopup()).toBeNull();
    }
    expect(seen).toEqual(["T-1", null, "T-2", null]);
    expect(mounted.readTicketPopupVersion()).toBe(4);
  } finally {
    unsubscribe();
    vi.doUnmock("./ticketPopupState");
    mounted.resetTicketOpenForTest();
  }
});
