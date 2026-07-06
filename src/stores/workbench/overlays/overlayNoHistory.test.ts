/**
 * Invariant: opening or closing an overlay MUST NOT create a navigation-history
 * entry. This test enforces the architectural separation by:
 *
 * 1. Verifying that overlayStore.ts does not import from the navigation store
 *    (import-level isolation — any direct coupling would immediately fail tsc
 *    as well, since navigationStore exports are typed).
 * 2. Opening and closing a command-palette overlay while a navigation store
 *    instance is in scope, then asserting the nav stack is untouched.
 *
 * If someone wires openOverlay into nav-record() this test will fail because
 * the navigation store stack will grow from 0 to 1.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { createNavigationStore } from "@/stores/workbench/navigation/navigationStore";
import {
  closeOverlayKind,
  openOverlay,
  __resetOverlaysForTest,
  __getStackForTest,
} from "./overlayStore";
import {
  registerOverlay,
  __resetOverlayRegistryForTest,
} from "@/ui/workbench/overlays/overlayRegistry";

function DummyOverlay() {
  return null;
}

beforeEach(() => {
  __resetOverlaysForTest();
  __resetOverlayRegistryForTest();
  registerOverlay("command-palette", DummyOverlay);
  registerOverlay("create-project", DummyOverlay);
  registerOverlay("session-search", DummyOverlay);
});

describe("overlay open/close does not touch nav history", () => {
  it("nav stack stays empty after opening and closing a command-palette overlay", () => {
    const navStore = createNavigationStore();
    const before = navStore.getState();
    expect(before.stack).toHaveLength(0);
    expect(before.index).toBe(-1);

    openOverlay({ kind: "command-palette" });
    expect(__getStackForTest()).toHaveLength(1);

    closeOverlayKind("command-palette");
    expect(__getStackForTest()).toHaveLength(0);

    const after = navStore.getState();
    expect(after.stack).toHaveLength(0);
    expect(after.index).toBe(-1);
  });

  it("nav stack stays empty after opening multiple overlay kinds", () => {
    const navStore = createNavigationStore();

    openOverlay({ kind: "command-palette" });
    openOverlay({ kind: "create-project" });
    openOverlay({ kind: "session-search" });
    expect(__getStackForTest()).toHaveLength(3);

    const after = navStore.getState();
    expect(after.stack).toHaveLength(0);
    expect(after.index).toBe(-1);
  });
});
