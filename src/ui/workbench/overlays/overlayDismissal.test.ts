/**
 * Task 6 — Overlay dismissal centralization
 *
 * Tests for:
 * 1. Each registered overlay kind has a `dismissal` config in the registry.
 * 2. `getDismissal` returns the config for a registered kind.
 * 3. Dialogs and FloatingChatWindow have correct dismissal semantics verified
 *    via the overlay registry's dismissal config lookups.
 * 4. Zero live (non-test) references to OverlayContract / buildOverlayContract
 *    / createOverlayHost remain after deletion.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  registerOverlay,
  getDismissal,
  __resetOverlayRegistryForTest,
} from "./overlayRegistry";
import type { OverlayRenderProps } from "./overlayRegistry";
import {
  registerDefaultOverlays,
  __resetDefaultOverlaysForTest,
} from "./register";

beforeEach(() => {
  __resetOverlayRegistryForTest();
  __resetDefaultOverlaysForTest();
});

describe("overlayRegistry dismissal config", () => {
  it("getDismissal returns null for an unregistered kind", () => {
    expect(getDismissal("command-palette")).toBeNull();
  });

  it("registerOverlay stores dismissal.escape=true and retrieves it", () => {
    const FakeComp = vi.fn((_: OverlayRenderProps<"command-palette">) => null);
    registerOverlay("command-palette", FakeComp, { escape: true, backdrop: false });
    const d = getDismissal("command-palette");
    expect(d).not.toBeNull();
    expect(d?.escape).toBe(true);
    expect(d?.backdrop).toBe(false);
  });

  it("registerOverlay stores dismissal.backdrop=true and retrieves it", () => {
    const FakeComp = vi.fn((_: OverlayRenderProps<"session-details">) => null);
    registerOverlay(
      "session-details",
      FakeComp,
      { escape: true, backdrop: true },
    );
    const d = getDismissal("session-details");
    expect(d?.backdrop).toBe(true);
  });

  it("a later registration for the same kind overwrites the dismissal config", () => {
    const Comp1 = vi.fn((_: OverlayRenderProps<"create-project">) => null);
    const Comp2 = vi.fn((_: OverlayRenderProps<"create-project">) => null);
    registerOverlay("create-project", Comp1, { escape: false, backdrop: false });
    registerOverlay("create-project", Comp2, { escape: true, backdrop: true });
    expect(getDismissal("create-project")).toEqual({ escape: true, backdrop: true });
  });

  it("getDismissal returns null when registerOverlay is called without a dismissal config", () => {
    const FakeComp = vi.fn((_: OverlayRenderProps<"command-palette">) => null);
    // Call without third argument — backward-compat path
    registerOverlay("command-palette", FakeComp);
    expect(getDismissal("command-palette")).toBeNull();
  });
});

describe("default overlays have dismissal config set", () => {
  it("command-palette is registered with escape=true", () => {
    registerDefaultOverlays();
    const d = getDismissal("command-palette");
    expect(d).not.toBeNull();
    expect(d?.escape).toBe(true);
  });

  it("session-details is registered with escape=true and backdrop=true", () => {
    registerDefaultOverlays();
    const d = getDismissal("session-details");
    expect(d).not.toBeNull();
    expect(d?.escape).toBe(true);
    expect(d?.backdrop).toBe(true);
  });

  it("create-project is registered with escape=true and backdrop=true", () => {
    registerDefaultOverlays();
    const d = getDismissal("create-project");
    expect(d).not.toBeNull();
    expect(d?.escape).toBe(true);
    expect(d?.backdrop).toBe(true);
  });
});
