import { describe, expect, it } from "vitest";
import {
  overlayBand,
  overlayRefKey,
  type OverlayRef,
} from "./overlayRef";

// NOTE: there is deliberately NO session-details overlay kind. The session
// brief is the ⓘ right-rail inspector surface, never a modal (Owner 2026-07-05).

describe("overlayBand", () => {
  it('returns "modal" for command-palette', () => {
    expect(overlayBand({ kind: "command-palette" })).toBe("modal");
  });

  it('returns "modal" for create-project', () => {
    expect(overlayBand({ kind: "create-project" })).toBe("modal");
  });

  it('returns "modal" for session-search', () => {
    expect(overlayBand({ kind: "session-search" })).toBe("modal");
  });
});

describe("overlayRefKey", () => {
  it("returns a stable key for command-palette", () => {
    const ref: OverlayRef = { kind: "command-palette" };
    expect(overlayRefKey(ref)).toBe("command-palette");
    // calling again produces the same string
    expect(overlayRefKey(ref)).toBe("command-palette");
  });

  it("returns a stable key for create-project", () => {
    expect(overlayRefKey({ kind: "create-project" })).toBe("create-project");
  });

  it("returns a stable key for session-search", () => {
    expect(overlayRefKey({ kind: "session-search" })).toBe("session-search");
  });

  it("two refs with the same kind produce equal keys", () => {
    const a: OverlayRef = { kind: "create-project" };
    const b: OverlayRef = { kind: "create-project" };
    expect(overlayRefKey(a)).toBe(overlayRefKey(b));
  });
});
