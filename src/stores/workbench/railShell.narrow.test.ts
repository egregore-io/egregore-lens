// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  activateRailDomain,
  closeRailPeek,
  getRailShellState,
  resetRailShellForTests,
  setRailShellMode,
  setRailShellNarrowForTests,
} from "./railShell";

const STORAGE_KEY = "lens.rail-shell.v1";

function persisted() {
  return JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null");
}

afterEach(() => {
  window.localStorage.clear();
  resetRailShellForTests();
});

describe("rail shell narrow form (X-001)", () => {
  it("holds an expanded rail to its spine while narrow, and restores it after", () => {
    resetRailShellForTests({ mode: "expanded", domain: "sessions" });
    setRailShellNarrowForTests(true);
    expect(getRailShellState()).toMatchObject({ mode: "spine", narrow: true, peek: false });
    setRailShellNarrowForTests(false);
    expect(getRailShellState()).toEqual({ mode: "expanded", domain: "sessions" });
  });

  it("opens and closes the panel as an overlay without touching the saved preference", () => {
    resetRailShellForTests({ mode: "spine", domain: "sessions" });
    setRailShellNarrowForTests(true);

    activateRailDomain("agents");
    expect(getRailShellState()).toMatchObject({ mode: "expanded", domain: "agents", peek: true });
    expect(persisted()).toEqual({ mode: "spine", domain: "agents" });

    // The same icon again closes the overlay.
    activateRailDomain("agents");
    expect(getRailShellState()).toMatchObject({ mode: "spine", peek: false });
    expect(persisted().mode).toBe("spine");
  });

  it("routes the collapse control and Ctrl+B to the overlay while narrow", () => {
    resetRailShellForTests({ mode: "expanded", domain: "sessions" });
    setRailShellNarrowForTests(true);
    setRailShellMode("expanded");
    expect(getRailShellState()).toMatchObject({ mode: "expanded", peek: true });
    closeRailPeek();
    expect(getRailShellState()).toMatchObject({ mode: "spine", peek: false });
    // The saved preference was never changed.
    setRailShellNarrowForTests(false);
    expect(getRailShellState().mode).toBe("expanded");
  });

  it("drops an open overlay when the window widens", () => {
    resetRailShellForTests({ mode: "spine", domain: "sessions" });
    setRailShellNarrowForTests(true);
    activateRailDomain("sessions");
    setRailShellNarrowForTests(false);
    setRailShellNarrowForTests(true);
    expect(getRailShellState()).toMatchObject({ mode: "spine", peek: false });
  });

  it("keeps the same state object while nothing changes", () => {
    resetRailShellForTests({ mode: "expanded", domain: "sessions" });
    const before = getRailShellState();
    closeRailPeek();
    expect(getRailShellState()).toBe(before);
  });
});
