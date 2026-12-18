// @vitest-environment jsdom
// T-1806 (re-ported from T-910 story 4): "moving a tab moves its state", across OS windows. A native chat tab's
// draft (story 2's registry, keyed by exact session) leaves with the tab and is waiting for
// its composer in the new window; the old window keeps no copy.
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  exportTabState,
  importTabState,
  registeredTabStateCarrierIds,
  releaseTabState,
} from "@/stores/workbench/windows/tabStateCarriers";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import { inspectComposerDrafts, resetComposerDraftsForTests, useComposerDrafts } from "./ComposerDraft";

const architectKey = "egregore.session:s-timber\u0000\u0000session:s-timber";
const architect: SurfaceInstance = {
  id: "surface-timber",
  kind: "chat",
  title: "Timber",
  sessionId: "s-timber",
  closePolicy: "close-leaf",
  regionAffinity: "main",
};

afterEach(() => {
  cleanup();
  resetComposerDraftsForTests();
});

describe("a native chat's draft moves with its tab to another window", () => {
  it("is registered with the draft registry's module", () => {
    expect(registeredTabStateCarrierIds()).toContain("native-drafts");
  });

  it("exports the session's draft text, the destination retains it under the same key, the source lets go", () => {
    const { result } = renderHook(() => useComposerDrafts());
    act(() => { result.current.draftFor(architectKey).setText("half a thought"); });
    act(() => { result.current.draftFor("egregore.session:s-bravo\u0000\u0000session:s-bravo").setText("Bravo's"); });

    const state = exportTabState(architect);
    expect(state["native-drafts"]).toEqual([{ key: architectKey, text: "half a thought" }]);

    // The source lets go of Timber's draft only (Bravo's stays).
    releaseTabState(architect);
    expect(inspectComposerDrafts().map((entry) => entry.key)).not.toContain(architectKey);
    expect(inspectComposerDrafts().some((entry) => entry.text === "Bravo's")).toBe(true);

    // In the destination (a fresh registry), the draft waits for Timber's composer.
    resetComposerDraftsForTests();
    importTabState(architect, state);
    expect(inspectComposerDrafts()).toContainEqual(
      expect.objectContaining({ key: architectKey, text: "half a thought", seated: false }),
    );
    const { result: destination } = renderHook(() => useComposerDrafts());
    expect(destination.current.draftFor(architectKey).getSnapshot().text).toBe("half a thought");
  });

  it("a chat with no session (a blank draft) carries nothing by session key", () => {
    const blank: SurfaceInstance = { ...architect, id: "surface-blank", sessionId: undefined, title: "New conversation" };
    expect(exportTabState(blank)["native-drafts"]).toBeUndefined();
  });
});
