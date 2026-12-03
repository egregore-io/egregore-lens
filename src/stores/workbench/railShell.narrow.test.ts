// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  activateRailDomain,
  bindRailShellLayoutSink,
  closeRailPeek,
  getRailShellState,
  resetRailShellForTests,
  setRailShellMode,
  setRailShellNarrowForTests,
} from "./railShell";

// The saved preference is the layout store's left-rail chrome (T-639 Step 5);
// a sink stands in for it. Narrow and peek never reach it.
let saved: { mode: string; domain: string } | null = null;
function persisted() {
  return saved;
}

function bindSink() {
  bindRailShellLayoutSink({
    setChrome: ({ chromeMode, railDomain }) => {
      saved = { mode: chromeMode, domain: railDomain };
    },
  });
}

/** Reset the shell (which unbinds any sink), then bind the stand-in sink. */
function reset(next?: Parameters<typeof resetRailShellForTests>[0]) {
  resetRailShellForTests(next);
  saved = null;
  bindSink();
}

beforeEach(() => {
  saved = null;
  bindSink();
});

afterEach(() => {
  resetRailShellForTests();
});

describe("rail shell narrow form (X-001)", () => {
  it("holds an expanded rail to its spine while narrow, and restores it after", () => {
    reset({ mode: "expanded", domain: "sessions" });
    setRailShellNarrowForTests(true);
    expect(getRailShellState()).toMatchObject({ mode: "spine", narrow: true, peek: false });
    setRailShellNarrowForTests(false);
    expect(getRailShellState()).toEqual({ mode: "expanded", domain: "sessions" });
  });

  it("opens and closes the panel as an overlay without touching the saved preference", () => {
    reset({ mode: "spine", domain: "sessions" });
    setRailShellNarrowForTests(true);

    activateRailDomain("agents");
    expect(getRailShellState()).toMatchObject({ mode: "expanded", domain: "agents", peek: true });
    expect(persisted()).toEqual({ mode: "spine", domain: "agents" });

    // The same icon again closes the overlay.
    activateRailDomain("agents");
    expect(getRailShellState()).toMatchObject({ mode: "spine", peek: false });
    expect(persisted()?.mode).toBe("spine");
  });

  it("routes the collapse control and Ctrl+B to the overlay while narrow", () => {
    reset({ mode: "expanded", domain: "sessions" });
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
    reset({ mode: "spine", domain: "sessions" });
    setRailShellNarrowForTests(true);
    activateRailDomain("sessions");
    setRailShellNarrowForTests(false);
    setRailShellNarrowForTests(true);
    expect(getRailShellState()).toMatchObject({ mode: "spine", peek: false });
  });

  it("keeps the same state object while nothing changes", () => {
    reset({ mode: "expanded", domain: "sessions" });
    const before = getRailShellState();
    closeRailPeek();
    expect(getRailShellState()).toBe(before);
  });
});
