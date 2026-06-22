import { describe, expect, it } from "vitest";
import { seedRefFromLayout } from "./seedNavigation";
import { makeLayoutWithMainChat } from "./testFixtures";

describe("seedRefFromLayout", () => {
  it("derives a session ref from a hydrated main-chat layout", () => {
    const ref = seedRefFromLayout({
      layout: makeLayoutWithMainChat(),
      activeSessionId: "s1",
      activeTakeoverViewId: null,
      activePage: null,
      marketplaceSubView: null,
      paramPolicy: () => [],
    });
    expect(ref).toEqual({ kind: "session", sessionId: "s1" });
  });

  it("throws when the layout has no navigable main view", () => {
    // Empty layout: no surfaces, no active session → deriveViewState returns null
    const emptyLayout = makeLayoutWithMainChat();
    // Remove all surfaces so the layout yields null
    const noSurfaceLayout = {
      ...emptyLayout,
      surfaces: {},
      regions: {
        ...emptyLayout.regions,
        main: {
          ...emptyLayout.regions.main,
          activeSurfaceId: null,
        },
      },
    };
    expect(() =>
      seedRefFromLayout({
        layout: noSurfaceLayout as typeof emptyLayout,
        activeSessionId: null,
        activeTakeoverViewId: null,
        activePage: null,
        marketplaceSubView: null,
        paramPolicy: () => [],
      }),
    ).toThrow(/no navigable ViewRef/i);
  });
});
